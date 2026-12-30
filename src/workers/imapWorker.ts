import { Worker, type Job } from 'bullmq';
import * as tls from 'node:tls';
import { ownWords } from '../lib/replyText.js';
import { simpleParser } from 'mailparser';
import { QUEUE_IMAP, redisConnection } from '../lib/queue.js';
import { logger } from '../lib/logger.js';
import { config } from '../config.js';
import { deriveImapHost, IMAP_PORT } from '../lib/imapHost.js';
import { withTenant, withRlsBypass, type PrismaTx } from '../lib/tenantContext.js';

// Diagnostic-only: node-imap's own connect error swallows which cert was
// actually presented, so a self-signed-cert failure gives no way to tell
// "target server changed its cert" apart from "something on the network
// path is intercepting this connection and presenting its own cert" (e.g.
// endpoint security software doing TLS inspection, or a platform egress
// proxy). Logging the offered cert's issuer/subject on every connect costs
// nothing and turns that into a one-line answer next time this fails.
// checkServerIdentity's return value is unchanged (delegates to Node's own
// default check) -- this only observes, it does not loosen validation.
function loggingCheckServerIdentity(
  hostname: string,
  cert: import('node:tls').PeerCertificate,
): Error | undefined {
  logger.info(
    { hostname, issuer: cert.issuer, subject: cert.subject },
    'IMAP TLS peer certificate',
  );
  return tls.checkServerIdentity(hostname, cert);
}

interface ImapTickPayload {
  tick: true;
}

// Classify a reply using Claude Haiku and return intent category
async function classifyReplyBody(
  body: string,
): Promise<{ category: string; confidence: number; suggested_action: string }> {
  try {
    const apiKey = (config as Record<string, unknown>)['ANTHROPIC_API_KEY'] as string | undefined;
    if (!apiKey) return { category: 'unknown', confidence: 0, suggested_action: 'reply' };

    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'claude-haiku-4-5-20251001',
        max_tokens: 256,
        messages: [
          {
            role: 'user',
            content: `Classify this cold email reply into one category. Return JSON only.\n\nCategories: interested, not_interested, out_of_office, question, unsubscribe, bounced, unknown\n\nReply:\n${body.slice(0, 1000)}\n\nReturn: {"category":"...","confidence":0.0-1.0,"suggested_action":"reply|stop|pause|unsubscribe"}`,
          },
        ],
      }),
    });

    if (!response.ok) return { category: 'unknown', confidence: 0, suggested_action: 'reply' };
    const data = (await response.json()) as { content?: Array<{ text?: string }> };
    const raw = data.content?.[0]?.text?.trim() ?? '{}';
    const stripped = raw
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();
    const jsonMatch = stripped.match(/\{[\s\S]*\}/);
    return JSON.parse(jsonMatch ? jsonMatch[0] : stripped) as {
      category: string;
      confidence: number;
      suggested_action: string;
    };
  } catch {
    return { category: 'unknown', confidence: 0, suggested_action: 'reply' };
  }
}

// Auto-enroll a lead in any REPLIED-triggered subsequences of the parent sequence
//
// Takes `tx` rather than opening its own withTenant() transaction: every
// caller already runs inside a withTenant(mailbox.apiKeyId, ...) block for
// this same reply, and a nested $transaction here would risk a deadlock /
// undefined-behavior situation with the outer one. The caller threads its
// own tx down instead.
async function triggerSubsequences(
  tx: PrismaTx,
  parentSequenceId: string,
  email: string,
  triggerEvent: string,
  variables: Record<string, unknown>,
): Promise<void> {
  const subsequences = await tx.sequence.findMany({
    where: { parentSequenceId, triggerEvent },
    include: { steps: { orderBy: { stepOrder: 'asc' } } },
  });

  for (const sub of subsequences) {
    const existing = await tx.sequenceEnrollment.findUnique({
      where: { sequenceId_email: { sequenceId: sub.id, email } },
    });
    if (existing) continue;

    const delay = (sub.triggerDelayDays ?? 0) * 24 * 60 * 60 * 1000;
    const nextSendAt = sub.steps.length > 0 ? new Date(Date.now() + delay) : null;

    await tx.sequenceEnrollment
      .create({
        data: {
          sequenceId: sub.id,
          email,
          variables: variables as never,
          nextSendAt,
          status: 'active',
          currentStep: 0,
        },
      })
      .catch(() => {
        /* ignore if already exists */
      });

    logger.info({ subsequenceId: sub.id, email, triggerEvent }, 'Auto-enrolled in subsequence');
  }
}

const IMAP_MAILBOX_TIMEOUT_MS = 45_000;

function timeoutAfter(ms: number, label: string): Promise<never> {
  return new Promise((_resolve, reject) => {
    setTimeout(() => reject(new Error(`IMAP poll timed out after ${ms}ms (${label})`)), ms);
  });
}

async function pollOneMailbox(mailbox: {
  id: string;
  apiKeyId: string;
  type: string;
  host: string | null;
  port: number | null;
  username: string;
  passwordEnc: string | null;
  oauthTokenEnc: string | null;
}): Promise<void> {
  let connection: Awaited<ReturnType<typeof import('imap-simple').connect>> | null = null;
  try {
    const imap = await import('imap-simple').catch(() => null);
    if (!imap) {
      logger.warn('imap-simple not installed — skipping IMAP poll');
      return;
    }

    let authConfig: { password?: string; xoauth2?: string };
    if (mailbox.oauthTokenEnc) {
      const { getOAuthAccessToken, buildXoauth2Token } = await import('../lib/oauth/tokens.js');
      const { accessToken } = await getOAuthAccessToken(mailbox.oauthTokenEnc);
      authConfig = { xoauth2: buildXoauth2Token(mailbox.username, accessToken) };
    } else {
      const { decryptValue } = await import('../lib/crypto.js');
      const mailboxSecret = config.MAILBOX_CREDS_SECRET ?? config.API_KEY_SALT;
      authConfig = { password: decryptValue(mailbox.passwordEnc!, mailboxSecret) };
    }

    connection = await imap.connect({
      // Cast: node-imap's types mark password required even when xoauth2
      // is supplied instead (see imapHost.ts for the same note).
      imap: {
        user: mailbox.username,
        host: deriveImapHost(mailbox.host ?? 'imap.gmail.com'),
        port: IMAP_PORT,
        tls: true,
        // node-imap wraps a not-yet-connected net.Socket in tls.connect(),
        // then connects that socket separately -- servername isn't
        // reliably defaulted from `host` in that pre-existing-socket
        // path the way a from-scratch tls.connect(host, port) defaults
        // it. Without it, SNI can go out empty/wrong, and Gmail's TLS
        // frontend serves a fallback cert for unrecognized SNI that
        // fails as "self-signed" -- confirmed by an isolated tls.connect
        // to the same host/port with servername set succeeding
        // (Google Trust Services WR2, authorized: true) in the same
        // process where this real connection was failing.
        tlsOptions: {
          rejectUnauthorized: true,
          servername: deriveImapHost(mailbox.host ?? 'imap.gmail.com'),
          checkServerIdentity: loggingCheckServerIdentity,
        },
        authTimeout: 10000,
        ...authConfig,
      } as import('imap').Config,
    });

    await connection.openBox('INBOX');
    const since = new Date(Date.now() - 15 * 60 * 1000);
    // Fetch the whole raw RFC822 source ('' body spec) and hand it to
    // mailparser instead of hand-parsing IMAP header fields + a raw TEXT
    // body ourselves. The previous approach had two confirmed bugs found
    // via a real live test (2026-09-14): (1) the From-address regex had
    // two alternatives (bracketed vs bare email) but always read capture
    // group 1, so a bare "From: user@domain" header with no display name
    // — a real, common shape — produced an empty fromEmail, silently
    // breaking every reply-to-enrollment match; (2) the 'TEXT' IMAP body
    // spec returns the full raw MIME body for a multipart message
    // (boundaries, Content-Type headers and all), not an extracted
    // plain-text part, so bodySnippet (and therefore AI classification)
    // was fed raw MIME boilerplate instead of the actual reply text.
    // mailparser is already a dependency and already used the same way
    // in smtp-relay.ts — reusing that established, correct pattern here.
    const messages = await connection.search(['UNSEEN', ['SINCE', since.toUTCString()]], {
      bodies: [''],
      markSeen: false,
    });

    for (const msg of messages) {
      const rawPart = msg.parts.find((p: { which: string }) => p.which === '');
      if (!rawPart) continue;
      const raw = Buffer.isBuffer(rawPart.body)
        ? rawPart.body
        : Buffer.from(String(rawPart.body ?? ''), 'utf8');
      if (raw.length === 0) continue;

      const parsedMail = await simpleParser(raw);

      const inReplyTo = (parsedMail.inReplyTo ?? '').replace(/[<>]/g, '');
      const messageId = (parsedMail.messageId ?? '').replace(/[<>]/g, '');
      const fromEmail = parsedMail.from?.value?.[0]?.address ?? '';
      const subject = parsedMail.subject ?? '';
      // mailparser types .html as `string | false` (false when absent) —
      // `||`, not `??`, so that falsy-false correctly falls through to
      // the next candidate instead of stringifying to "false".
      const bodySnippet = (parsedMail.text || parsedMail.html || '').toString().slice(0, 500);

      // Mail stays unread and IMAP's SINCE goes by date, so every poll sees the same message again. Record it once.
      const seen = await withTenant(mailbox.apiKeyId, (tx) =>
        tx.replyEvent.findFirst({
          where: messageId
            ? { mailboxId: mailbox.id, messageId }
            : { mailboxId: mailbox.id, fromEmail: fromEmail.toLowerCase(), subject: subject || null, bodySnippet: bodySnippet || null },
          select: { id: true },
        }),
      );
      if (seen) continue;

      let enrollmentId: string | null = null;
      if (inReplyTo || fromEmail) {
        // Scoped to THIS mailbox — without mailboxId, a reply to one
        // tenant's cold outreach could match another tenant's active
        // enrollment for the same address (e.g. two accounts both
        // emailing the same person), silently pausing the wrong
        // sequence and misattributing the reply.
        const { enrollment, seq } = await withTenant(mailbox.apiKeyId, async (tx) => {
          const enrollment = await tx.sequenceEnrollment.findFirst({
            where: { email: fromEmail.toLowerCase(), status: 'active', mailboxId: mailbox.id },
            select: { id: true, sequenceId: true, status: true, variables: true },
          });

          const seq = enrollment
            ? await tx.sequence.findUnique({
                where: { id: enrollment.sequenceId },
                select: { stopOnReply: true, apiKeyId: true },
              })
            : null;

          return { enrollment, seq };
        });

        if (enrollment) {
          enrollmentId = enrollment.id;

          // AI classify the reply to determine intent
          const words = ownWords((parsedMail.text || parsedMail.html || '').toString());
          const classification = words
            ? await classifyReplyBody(words)
            : { category: 'unknown', confidence: 0, suggested_action: 'reply' };

          logger.info(
            { fromEmail, category: classification.category, confidence: classification.confidence },
            'Reply classified',
          );

          // OOO auto-replies: pause the enrollment for 3 business days so the
          // sequence resumes after the lead returns from vacation. We advance
          // nextSendAt rather than changing status so the enrollment stays
          // active and the lead isn't treated as having replied.
          if (classification.category === 'out_of_office') {
            const resumeAt = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000);
            await withTenant(mailbox.apiKeyId, async (tx) => {
              await tx.sequenceEnrollment
                .update({
                  where: { id: enrollment.id },
                  data: { nextSendAt: resumeAt },
                })
                .catch(() => {});
              await tx.replyEvent
                .create({
                  data: {
                    mailboxId: mailbox.id,
                    fromEmail: fromEmail.toLowerCase(),
                    inReplyToMessageId: inReplyTo || null,
                    messageId: messageId || null,
                    enrollmentId: enrollment.id,
                    subject: subject || null,
                    bodySnippet: bodySnippet || null,
                  },
                })
                .catch(() => {});
            });
            logger.info({ fromEmail, resumeAt }, 'OOO detected — pausing enrollment for 3 days');
            continue;
          }

          // Bounce and unsubscribe both mean "stop sending" regardless of the
          // sequence's stopOnReply setting — that flag is about whether a
          // genuine human reply pauses the sequence, not a compliance gate.
          // Suppressing on unsubscribe intent but still leaving the
          // enrollment 'active' (as this did before) would keep sending
          // after an explicit opt-out whenever stopOnReply was off.
          const isHardStop =
            classification.category === 'unsubscribe' || classification.category === 'bounced';
          const enrollmentStatus =
            classification.category === 'bounced'
              ? 'bounced'
              : classification.category === 'unsubscribe'
                ? 'unsubscribed'
                : isHardStop || seq?.stopOnReply
                  ? 'replied'
                  : 'active';

          await withTenant(mailbox.apiKeyId, async (tx) => {
            await tx.sequenceEnrollment.update({
              where: { id: enrollment.id },
              data: { status: enrollmentStatus, repliedAt: new Date() },
            });

            // Scoped to this reply's own tenant (seq.apiKeyId) — without it, a
            // reply to one tenant's outreach would silently overwrite a
            // DIFFERENT tenant's Lead record for the same prospect email
            // (two accounts emailing the same person is common), corrupting
            // that other tenant's lead status/repliedAt. If the sequence
            // lookup above came back empty, skip rather than fall back to an
            // unscoped update.
            if (seq?.apiKeyId) {
              await tx.lead
                .updateMany({
                  where: { email: fromEmail.toLowerCase(), apiKeyId: seq.apiKeyId },
                  data: {
                    status:
                      classification.category === 'interested'
                        ? 'interested'
                        : classification.category === 'not_interested'
                          ? 'not_interested'
                          : classification.category === 'unsubscribe'
                            ? 'unsubscribed'
                            : classification.category === 'bounced'
                              ? 'bounced'
                              : 'replied',
                    repliedAt: new Date(),
                  },
                })
                .catch(() => {});
            }

            // Only a genuine reply should re-enroll the lead in REPLIED-triggered
            // subsequences — a bounce or unsubscribe isn't a signal to follow up.
            if (!isHardStop) {
              const vars = (enrollment.variables as Record<string, unknown>) ?? {};
              await triggerSubsequences(
                tx,
                enrollment.sequenceId,
                fromEmail.toLowerCase(),
                'REPLIED',
                vars,
              );
            }
          });

          // Unsubscribe or bounce (an NDR landing in the inbox — the only
          // bounce signal a mailbox-based SMTP send ever produces, since it
          // never goes through SES/SNS) both go on the shared suppression
          // list so no other sequence or campaign can reach this address
          // either. Missing the bounce case here meant an address that
          // hard-bounced through a connected mailbox stayed fully sendable
          // everywhere else — the exact gap this list exists to close.
          // Pulled out of the withTenant block above and run via
          // withRlsBypass instead: Suppression is deliberately global, so
          // an existing row owned by a different tenant must stay visible
          // (no-op'd via update: {}) instead of RLS-hiding it and
          // crashing the upsert's INSERT path on the unique constraint.
          if (classification.category === 'unsubscribe' || classification.category === 'bounced') {
            await withRlsBypass((tx) =>
              tx.suppression.upsert({
                where: { email: fromEmail.toLowerCase() },
                update: {},
                create: {
                  email: fromEmail.toLowerCase(),
                  reason:
                    classification.category === 'unsubscribe' ? 'unsubscribed' : 'hard_bounce',
                  apiKeyId: seq?.apiKeyId ?? '',
                },
              }),
            ).catch(() => {});
          }
        }
      }

      // Persist reply event
      await withTenant(mailbox.apiKeyId, (tx) =>
        tx.replyEvent.create({
          data: {
            mailboxId: mailbox.id,
            fromEmail: fromEmail.toLowerCase(),
            inReplyToMessageId: inReplyTo || null,
            messageId: messageId || null,
            enrollmentId: enrollmentId,
            subject: subject || null,
            bodySnippet: bodySnippet || null,
          },
        }),
      ).catch(() => {});
    }
  } catch (err) {
    logger.error({ err, mailboxId: mailbox.id }, 'IMAP poll failed for mailbox');
    // lastErrorMsg is the same field the dashboard shows as "mailbox
    // error" and that warmup's SMTP send failures write to — it's meant
    // to answer "is this mailbox broken for sending". IMAP poll (reply
    // detection) has historically been unreliable for every mailbox on
    // every provider due to a network-level restriction we don't control
    // (see imapHost.ts), so writing this error here would put a permanent,
    // uninformative "self-signed certificate" banner on literally every
    // IMAP-enabled mailbox regardless of whether sending works fine —
    // exactly the kind of silent-background-failure-turned-confusing-UI
    // this product is trying not to be. Keep it in our own logs (for
    // support/debugging) without surfacing it to the customer until the
    // underlying IMAP restriction is actually fixed.
    await withTenant(mailbox.apiKeyId, (tx) =>
      tx.mailbox.update({
        where: { id: mailbox.id },
        data: { lastCheckedAt: new Date() },
      }),
    ).catch(() => {});
  } finally {
    // Always close, even on a mid-poll failure — an un-ended connection
    // left open on every error was a real, plausible contributor to the
    // recurring-tick hang documented on pollMailboxes() below: enough
    // lingering open sockets/auth sessions against the same mailbox could
    // make a later poll's own connect attempt hang indefinitely instead of
    // failing fast.
    if (connection) {
      try {
        connection.end();
      } catch {
        /* already closed */
      }
    }
  }
}

async function pollMailboxes(): Promise<void> {
  const cfg = config as Record<string, unknown>;
  if (!cfg['IMAP_POLL_ENABLED']) return;

  // Polls every tenant's connected mailbox for new replies; every downstream
  // write below (replyEvent, sequenceEnrollment, lead, suppression) is
  // scoped via this row's own mailbox.id/apiKeyId. withRlsBypass, not
  // withTenant: this sweep must see every tenant's mailboxes, not just one.
  const mailboxes = await withRlsBypass((tx) =>
    tx.mailbox.findMany({
      where: {
        status: 'active',
        OR: [{ passwordEnc: { not: null } }, { oauthTokenEnc: { not: null } }],
      },
      select: {
        id: true,
        apiKeyId: true,
        type: true,
        host: true,
        port: true,
        username: true,
        passwordEnc: true,
        oauthTokenEnc: true,
      },
    }),
  );

  logger.info({ mailboxCount: mailboxes.length }, 'IMAP tick starting');

  for (const mailbox of mailboxes) {
    // Real bug, live-confirmed 2026-09-14: a hang anywhere in a single
    // mailbox's poll (IMAP connect/openBox/search, or a slow OAuth token
    // refresh) had nothing bounding it. With the worker's concurrency
    // fixed at 1, one stuck mailbox silently blocked this job's promise
    // from ever resolving — no error, no completion log, nothing — which
    // meant the repeatable 'tick' job never finished and BullMQ never
    // started the next one. Observed directly: one successful poll right
    // after a deploy, then total silence for the next 50+ minutes despite
    // a 15-minute schedule. A hard per-mailbox timeout, racing the real
    // poll against a timer, ensures one bad mailbox can never take the
    // whole recurring poll down with it again.
    try {
      await Promise.race([
        pollOneMailbox(mailbox),
        timeoutAfter(IMAP_MAILBOX_TIMEOUT_MS, mailbox.username),
      ]);
    } catch (err) {
      logger.error(
        { err, mailboxId: mailbox.id, username: mailbox.username },
        'IMAP poll timed out or failed for mailbox — moving on',
      );
    }
  }

  logger.info({ mailboxCount: mailboxes.length }, 'IMAP tick complete');
}

export function startImapWorker(): Worker {
  const worker = new Worker<ImapTickPayload>(
    QUEUE_IMAP,
    async (_job: Job<ImapTickPayload>) => {
      await pollMailboxes();
    },
    {
      connection: redisConnection,
      concurrency: 1,
    },
  );

  worker.on('failed', (job, err) => {
    logger.error({ err, jobId: job?.id }, 'IMAP tick failed');
  });

  worker.on('error', (err) => {
    logger.error({ err }, 'IMAP worker error (non-fatal)');
  });

  return worker;
}

export async function scheduleImapTicks(queue: import('bullmq').Queue): Promise<void> {
  // A repeat is stored under its interval, so the old 15-minute one has to be removed by name.
  await queue.removeRepeatable('tick', { every: 15 * 60 * 1000 }, 'imap-tick-repeat');
  await queue.add(
    'tick',
    { tick: true },
    {
      repeat: { every: 5 * 60 * 1000 }, // every 5 minutes: someone who replied is waiting
      jobId: 'imap-tick-repeat',
    },
  );
}
