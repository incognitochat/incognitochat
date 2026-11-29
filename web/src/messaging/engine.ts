// Messaging: starting conversations through links, writing, and receiving.
//
// Who writes with which key (docs/protocol.md): a first message comes from a
// fresh conversation key of the sender and is written for the link's current
// encryption key; it carries the sender's reply mailbox and sender tag. The
// owner's first reply comes from a fresh conversation key of the owner and
// carries the owner's mailbox. From then on each side writes for the other's
// latest key, to the other's mailbox.
//
// An envelope counts only through the mailbox it belongs to (receive): one
// written for a link's key, through that link's intro mailbox; one written
// for a conversation's key, through our mailbox for that conversation.
//
// Sends carry no login: they go to POST /send with anonymous tokens, as many
// as the envelope costs (one for anything but a long text).

import { fromBase64Url, toBase64Url, utf8 } from '../crypto/encoding';
import { dropLooseLinkKeys, introMailbox, keyName, listLinks, looseLinkKeys, rotateLinkKey, setLinkMailbox, settleLinkChange, type LinkRecord } from '../account/links';
import {
  batchFor,
  countTokens,
  LOW_WATER,
  MAX_BATCH,
  MEDIA_BATCH,
  MEDIA_LOW_WATER,
  refillTokens,
  returnToken,
  takeToken,
  takeTokens,
  TOKEN_BATCH,
  type StoredToken,
  type TokenIssuer,
} from '../account/wallet';
import { ApiError, checkObject, NetworkError, type Api } from '../net/api';
import { MAX_SKEW_MS, stamper } from '../net/clock';
import type { Session } from '../net/session';
import { MAX_ENVELOPE, sendTokensFor } from '../protocol/envelope';
import { BundleMismatch, checkBundle, verifyBundle, type Bundle, type LinkRef } from '../protocol/link';
import { EDIT_GRACE_MS, EDIT_WINDOW_MS, editable, isReactionEmoji, MAX_TEXT_BYTES, newId, openMessage, sealMessage, type Draft, type Media, type Message, type Sticker } from '../protocol/message';
import { capEdits, getMeta, putMeta, unanswered, type ConversationRecord, type Database, type MessageRecord, type PendingEdit } from '../storage/db';
import { withLock, withLockIfFree } from '../sync/locks';
import {
  conversationKey,
  createConversationKey,
  deleteExpiredKeys,
  hasKey,
  hasLinkKey,
  indexKey,
  KEY_RETENTION_MS,
  keyFinder,
  lookupKey,
  scheduleKeyDeletion,
  sealedMatches,
  type KeyEntry,
} from './keys';
import { dropFromPool, pooled, POOL_LOW, POOL_REFILL, poolSize, refillPool, takeMailbox } from './pool';
import { couldCome, DAY, dayOf, endOf, forgetOld, isNewer, MAX_AGE, MAX_APPLIED, MAX_DROPPED, MAX_GONE, MAX_MINE, remember, remembers, tidy } from './replay';
import { accountSecret, idTag, label, senderTag } from './secret';
import {
  addMessage,
  answeredAt,
  attachmentsOf,
  clearMessages,
  deleteMessage,
  dropEmptyConversation,
  dropPendingEdits,
  dropStrayClocks,
  dropStrayFiles,
  dropStrayMessages,
  earlyFor,
  findLinkConversation,
  forgetEarly,
  forgetSentAt,
  forgetUploadDeletes,
  getConversation,
  getMedia,
  getMessage,
  getPendingEdits,
  getSweep,
  hasMessage,
  keepEarly,
  lastSent,
  listConversations,
  listRecords,
  getIds,
  ID_KINDS,
  mediaLock,
  newestTheirs,
  newLocalId,
  noteHad,
  noteSeenBefore,
  openPendingEdit,
  openPendingReaction,
  patchMessage,
  pendingUploadDeletes,
  putConversation,
  sealChatName,
  type ChatName,
  putMedia,
  putSweep,
  queueUploadDeletes,
  saveConversation,
  sealPendingEdit,
  sealPendingReaction,
  sendingLock,
  sentAt,
  sentEnvelopeAt,
  setFile,
  setMessageStatus,
  setReaction,
  setStatuses,
  setText,
  stillSending,
  strayConversations,
  strayFiles,
  SWEEP_GRACE_MS,
  SWEEP_KEPT,
  SWEEP_SCAN,
  takeSentAt,
  triedUploadDeletes,
  unread,
  withPreview,
  type ConversationIds,
  type LastSent,
  type LocalMedia,
  type MessageBody,
  type MessageView,
  type UploadDelete,
} from './store';
import { decryptFile, encryptFile, newFileKey, uploadSize } from '../crypto/media';
import { httpTransfer, TransferError, WrongSize, type Transfer } from '../net/transfer';

/** The most reactions to messages not here yet that a conversation keeps. */
const MAX_PENDING_REACTIONS = 100;
/** How many uploads one request deletes from the server (POST /media/delete takes at most 50). */
const UPLOAD_DELETE_BATCH = 50;
/**
 * The pause before each such request after the first, one at a time: a chat
 * with thousands of attachments goes at about 20 uploads a second (some 26
 * requests a minute), a fraction of the database's capacity and of the
 * firewall's limit on everyone's batches together (deletes-total).
 */
const UPLOAD_DELETE_PAUSE_MS = 2_000;
/**
 * How long a block answered not_found waits before asking once more. The
 * server reads the mailbox eventually consistent, so one made in about the
 * last second may not be found yet; not_found twice is a mailbox that is
 * gone (discarded already) or was never ours.
 */
const BLOCK_RETRY_MS = 2_000;
/** How many uploads are deleted at once, one per request, from an older server without POST /media/delete. */
const UPLOAD_DELETE_PARALLEL = 6;
/**
 * How long before an upload of ours, deleted just after it was made, is
 * asked for again when the server said it didn't know it: the server looks
 * uploads up from a copy that can lag a moment behind.
 */
const UPLOAD_DELETE_AGAIN_MS = 30_000;
/** The most messages, and the most files, one upkeep's sweep deletes (the rest wait for the next). */
const SWEEP_MOST = 200;
const MAX_INBOX_PAGES = 10;
/** After the server limits this device's inbox fetches, they pause this long, plus up to as much again (its limits are per minute). */
const SYNC_PAUSE_MS = 30_000;
/**
 * How long a confirmed item's ID is remembered, so a fetch that lists it
 * again (the server's reads lag a little) neither opens nor confirms it
 * twice. The server gives an item the same ID within the hour it's listed in.
 */
const CONFIRMED_FOR_MS = 2 * 3600 * 1000;
const MAX_CONFIRMED = 1000;
/** How long IDs that couldn't be confirmed yet are kept to confirm later: the server takes an ID for an hour or two after it listed it. */
const UNCONFIRMED_FOR_MS = 3600 * 1000;
/** How many IDs may wait to be confirmed before a sync stops reading more (three pages): else what can't be confirmed yet is read again and again. */
const MAX_PENDING = 150;
/**
 * The most messages one receipt names: the protocol takes 100, but 50 keep
 * a receipt in the smaller envelopes, at one send token (68 would fit).
 */
const MAX_SEEN = 50;
/**
 * When the first upkeep of this version found a conversation that might
 * go (forgetEmpty) without knowing when something last came for it (Unix
 * ms): kept from before that was known.
 */
const META_EMPTY_SINCE = 'empty-chats-since';
/** The most send tokens one envelope can cost: what the largest there can be costs. */
const MAX_SEND_TOKENS = sendTokensFor(MAX_ENVELOPE);
/**
 * Send tokens, media tokens and pooled mailboxes are fetched in the
 * background this long after they run low, plus up to TOP_UP_SPREAD_MS
 * more, at random (refillSoon).
 */
const TOP_UP_MIN_MS = 10_000;
const TOP_UP_SPREAD_MS = 80_000;
const META_BLOCKED = 'blocked-tags';
/** When the mailboxes were last checked (healMailboxes), Unix ms. */
const META_MAILBOXES_CHECKED = 'mailboxes-checked';
/** The most mailbox IDs one check sends: well within a request's size limit. */
const CHECK_CHUNK = 1000;
/** Our conversation keys are replaced every 6 to 9 days (docs/protocol.md, Key rotation), each conversation on its own schedule. */
const ROTATE_MIN = 6 * DAY;
const ROTATE_SPREAD = 3 * DAY;
/** How long a sender not answered yet trusts the link key it has before fetching the current one. */
const LINK_KEY_RECHECK = 3600 * 1000;
/**
 * After that fetch fails, the next waits 5 to 10 minutes, not the next send:
 * the key we have works for weeks yet, and a fetch with every send would
 * keep an address the firewall has turned away busy.
 */
export const LINK_KEY_RETRY_MS = 10 * 60_000;
/**
 * How long a conversation's former mailbox still counts once something came
 * through the current one: the other side wrote to the old one until our
 * message told them, and that may wait in the inbox for 30 days.
 */
const MAILBOX_GRACE = MAX_AGE;
/** The most former mailboxes a conversation keeps (it rarely has more than one). */
const MAX_FORMER_MAILBOXES = 8;
/**
 * How far ahead of the clock a quick run of sends in a conversation may
 * date them (stampIn): ten minutes, which takes 600 more sends there than
 * seconds, past what a person sends. Well within the hour's grace the other
 * side gives an edit (EDIT_GRACE_MS), so an edit the menu offers stays in
 * it with room to spare (for the second ticking over between the menu's
 * check and the edit's time, and for clocks); and far from the day ahead
 * past which they drop an envelope. Past it, what's sent next is dated by
 * the clock again.
 */
const MAX_RUN_LEAD_MS = 10 * 60_000;

export class NoTokens extends Error {
  constructor() {
    super('no send tokens');
    this.name = 'NoTokens';
  }
}

/**
 * An envelope that can't be judged yet: it was written for an older link
 * whose intro mailbox isn't known here, and the link's bundle can't be
 * fetched now. It stays in the inbox, unconfirmed, for the next sync.
 */
class NotYet extends Error {
  constructor() {
    super('not yet');
    this.name = 'NotYet';
  }
}

/** A sync failed partway, after it had stored changes: received is how many (as sync() counts them), error what stopped it. */
export class SyncFailed extends Error {
  constructor(
    readonly received: number,
    readonly error: unknown,
  ) {
    super('sync failed');
    this.name = 'SyncFailed';
  }
}

/** The day's new mailboxes are used up: no new chat can be started or answered until tomorrow. */
export class NoMailboxes extends Error {
  constructor() {
    super('no mailboxes');
    this.name = 'NoMailboxes';
  }
}

/**
 * The account holds as many mailboxes as the server allows (one for each
 * chat it started or answered, 4,000 in all): no new chat can be started or
 * answered until blocking someone frees one. Deleting a chat doesn't.
 */
export class MailboxLimit extends Error {
  constructor() {
    super('mailbox limit');
    this.name = 'MailboxLimit';
  }
}

/**
 * The firewall turned an upload away: too many requests from this address
 * (shared, maybe, with others behind it) for now, which lasts minutes. Its
 * media tokens are back in the wallet: the server never saw them.
 */
export class TurnedAway extends Error {
  constructor() {
    super('upload turned away');
    this.name = 'TurnedAway';
  }
}

/** A message of ours was deleted here (or its chat) before it went out: it isn't sent. */
class Cancelled extends Error {
  constructor() {
    super('send cancelled');
    this.name = 'Cancelled';
  }
}

export interface MessagingDeps {
  db: Database;
  /** For calls without login: sending, reading link bundles. */
  api: Api;
  /** For logged-in calls: inbox, mailboxes, tokens. */
  session: Session;
  issuer: TokenIssuer;
  /** The media-token issuer, which pays for uploads; without it attachments can't be sent. */
  mediaIssuer?: TokenIssuer;
  /** Unix milliseconds. */
  now?: () => number;
  /**
   * The time messages are dated by, Unix milliseconds: the server's clock as
   * this device knows it (net/clock.ts, messageNow), so that what we send
   * doesn't carry how far this device's own clock is off. What we send
   * carries it rounded down to the second (stamper), and what comes in is
   * set against it. now if not given.
   */
  messageNow?: () => number;
  /** Uploads and downloads attachments (tests use a fake). */
  transfer?: Transfer;
  /** Waits ms: before an upload is tried again, and between requests deleting uploads (tests don't wait). */
  wait?: (ms: number) => Promise<void>;
  /** Runs fn after ms, for work in the background (tests run it when they choose); returns what cancels it. */
  later?: (fn: () => void, ms: number) => () => void;
  /** Called after send tokens were spent or fetched, so the app can say when they run low. */
  onTokens?: () => void;
  /**
   * Called when a sync left something unconfirmed because a send of ours was
   * going out in its chat, once that send is done: syncing again then takes
   * it in.
   */
  onWaiting?: () => void;
  /** Called when a pause the server asked for ends (rate_limited), so the app syncs then: pushes that came meanwhile weren't acted on. */
  onResume?: () => void;
  /** Called when upkeep deleted keys whose time had come, so other copies of the app drop their unsealed copies (forgetKeys). */
  onKeysDeleted?: () => void;
  /** Called when upkeep found the account's link changed: a create or replace whose answer was lost, which the server had made. */
  onLinks?: () => void;
  /**
   * Called, instead of onLinks, when upkeep found the account's link changed
   * and it has a new signing key the user is still to be told of
   * (newKeyToTell): replaced because it couldn't get new keys any more, or a
   * change made with a new key whose answer was lost.
   */
  onNewLink?: () => void;
}

/** An attachment to send: the file, and what it is. */
export interface Outgoing {
  file: Uint8Array<ArrayBuffer>;
  media: Omit<Media, 'id' | 'k' | 'd'>;
}

/** One media token pays for this much of an upload (as the server counts). */
const TOKEN_BYTES = 1024 * 1024;
/**
 * How many times an upload is tried in all. Tries after the first cost no
 * tokens: the server gives an upload three fresh URLs for them, in the first
 * hours after paying. (An upload URL only starts a PUT within a minute.)
 */
const PUT_TRIES = 4;
/**
 * How long to wait before each try after the first: long enough for a poor
 * connection to come back, well within the server's 3 hours.
 */
const PUT_RETRY_MS = [2_000, 10_000, 30_000];
/**
 * How many uploads run at once. Browsers open about 6 connections to one
 * host, and an upload URL only starts a PUT within a minute, so the rest
 * wait here and ask for their URL once it's their turn.
 */
const UPLOADS_AT_ONCE = 2;

function checkUpload(value: unknown): { id: string; url: string } {
  const { id, url } = checkObject(value);
  if (typeof id !== 'string' || typeof url !== 'string' || !url.startsWith('https://')) throw new Error('bad upload');
  return { id, url };
}

/** POST /media/delete's answer: one result for each upload asked about, in their order. */
function checkDeleteResults(value: unknown, count: number): string[] {
  const { results } = checkObject(value);
  if (!Array.isArray(results) || results.length !== count || results.some((r) => typeof r !== 'string')) throw new Error('bad delete results');
  return results as string[];
}

/** A fresh upload URL, or word that the upload is stored already. */
function checkRenewal(value: unknown): string | 'uploaded' {
  const { url, uploaded } = checkObject(value);
  if (uploaded === true) return 'uploaded';
  if (typeof url !== 'string' || !url.startsWith('https://')) throw new Error('bad upload');
  return url;
}

/** The operator has paused uploads or downloads of attachments for now: try again later, not at once. */
export function isPaused(err: unknown): boolean {
  return err instanceof ApiError && (err.code === 'uploads_paused' || err.code === 'downloads_paused');
}

/**
 * Whether the firewall turned a request for an upload (POST /media) away:
 * 429 rate_limited, which the server itself never answers there. So the
 * request never reached the server, and neither did its tokens.
 */
function turnedAway(err: unknown): boolean {
  return err instanceof ApiError && err.status === 429 && err.code === 'rate_limited';
}

/**
 * Whether a send's failure says for sure that its message didn't go out:
 * the server refused it, or what came before it (a 4xx answer: a cap,
 * invalid_token, tokens_needed, a bad envelope), or there was nothing to
 * pay or answer with (NoTokens, NoMailboxes, MailboxLimit). Not a lost
 * answer, a timeout or a failing server (5xx): the message may have
 * arrived. The server answers every 4xx of POST /send before it stores the
 * envelope. This also relies on deliver() never trying a send again after
 * a lost answer: a refusal of that second try (invalid_token, its tokens
 * spent by the first) would no longer say the message didn't go out.
 */
function refusedOutright(err: unknown): boolean {
  return err instanceof NoTokens || err instanceof NoMailboxes || err instanceof MailboxLimit || (err instanceof ApiError && err.status >= 400 && err.status < 500);
}

/**
 * How long after it was first tried one of ours that wasn't sent can be
 * sent again: a day less than the other side remembers the IDs of messages
 * it took in or deleted (MAX_AGE, by the first one's time), so one that did
 * arrive and was deleted there can't come back.
 */
export const RESEND_WINDOW_MS = MAX_AGE - DAY;

/** How long an upload is used again with its message sent again (resend): a day less than uploads last (30 days). */
export const UPLOAD_REUSE_MS = 29 * DAY;

/**
 * Whether one of ours that wasn't sent can be sent again (resend), at `now`
 * (the clock messages are dated by): a message or a sticker, or an
 * attachment while its file is on this device, within RESEND_WINDOW_MS of
 * its first try.
 */
export function canResend(m: Pick<MessageView, 'out' | 'status' | 'file' | 'media' | 'legacyFile' | 'at' | 'firstAt'>, now: number): boolean {
  return m.out && m.status === 'failed' && now - (m.firstAt ?? m.at) < RESEND_WINDOW_MS && (!m.media || (m.file === 'local' && !m.legacyFile));
}

/**
 * The upload one of ours sent again goes with: one kept for it (it may have
 * arrived), made less than UPLOAD_REUSE_MS ago. Undefined for any other,
 * which is uploaded anew: its upload may be gone (refused, expired, or kept
 * by an older version, which deleted some on a refusal but kept their IDs).
 */
function uploadToReuse(m: Pick<MessageView, 'media' | 'uploadedAt'>, now: number): Media | undefined {
  return m.media?.id && m.uploadedAt !== undefined && now - m.uploadedAt < UPLOAD_REUSE_MS ? (m.media as Media) : undefined;
}

/** Whether one of ours sent again (resend) at `now` is uploaded then: an attachment without an upload to go with. */
export function resendUploads(m: Pick<MessageView, 'media' | 'uploadedAt'>, now: number): boolean {
  return !!m.media && !uploadToReuse(m, now);
}

/** An attachment without its upload's fields: to be uploaded (anew). */
function withoutUpload({ id: _id, k: _k, d: _d, ...media }: LocalMedia): LocalMedia {
  return media;
}

function mediaBody(text: string, replyTo: string | undefined, media: LocalMedia): MessageBody {
  return { text, ...(replyTo ? { replyTo } : {}), media };
}

function checkUrl(value: unknown): string {
  const { url } = checkObject(value);
  if (typeof url !== 'string' || !url.startsWith('https://')) throw new Error('bad download');
  return url;
}

interface InboxItem {
  id: string;
  mailbox: string;
  envelope: string;
}

/** POST /ack's answer: the IDs whose delete failed, to send again. */
function checkAck(value: unknown): { retry: string[] } {
  const { retry } = checkObject(value);
  if (retry === undefined) return { retry: [] };
  if (!Array.isArray(retry) || retry.some((id) => typeof id !== 'string')) throw new Error('bad ack');
  return { retry: retry as string[] };
}

function checkInbox(value: unknown): { items: InboxItem[]; more: boolean; next: string | null } {
  const { items, more, next } = checkObject(value);
  if (!Array.isArray(items) || typeof more !== 'boolean') throw new Error('bad inbox');
  // Where the next page starts: an item's key, which goes back in the URL.
  if (next !== undefined && (typeof next !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(next))) throw new Error('bad inbox');
  return {
    more,
    next: typeof next === 'string' ? next : null,
    items: items.map((i: unknown) => {
      const { id, mailbox, envelope } = checkObject(i);
      if (typeof id !== 'string' || typeof mailbox !== 'string' || typeof envelope !== 'string') throw new Error('bad item');
      return { id, mailbox, envelope };
    }),
  };
}

export function createMessaging(deps: MessagingDeps) {
  const { db, api, session, issuer, mediaIssuer } = deps;
  const now = deps.now ?? Date.now;
  const messageNow = deps.messageNow ?? now;
  const stamp = stamper(messageNow);
  /**
   * Whether what we send in a conversation, with the clock at `at`, carries
   * on a second after the last thing we sent there: if that's at or ahead of
   * the clock, the clock hasn't gone back a minute or more since the
   * furthest it got in that run of sends, and the run is less than ten
   * minutes ahead (MAX_RUN_LEAD_MS). Else it's dated by the clock.
   */
  function carriesOn(last: LastSent | undefined, at: number): last is LastSent {
    return last !== undefined && at <= last.at && (last.clock ?? last.at) - at < MAX_SKEW_MS && last.at - at < MAX_RUN_LEAD_MS;
  }
  /**
   * The time for what we send in a conversation (`at`): messageNow in whole
   * seconds, and a second after the last thing we sent there at least
   * (store.ts, takeSentAt), also from before a reload or from another copy
   * of the app. Times are whole seconds and the inbox gives envelopes in no
   * set order, so this way the other side never gets two of ours there with
   * the same time: it shows ours in the order written, and takes a later
   * edit, reaction, key or delete of the whole conversation as later. A
   * quick run of sends is dated ahead of the clock, a second apart, for as
   * long as it lasts: what follows it is dated after it, never among it.
   * Unless the clock went back a minute or more since the furthest it got in
   * that run (the device's, or the server's as the app knows it): then so
   * does this, as it would carry that clock on. Or the run is ten minutes
   * ahead (carriesOn). The time stays through a delete of the whole
   * conversation for both sides (store.ts, forgetSentAt), so what follows is
   * dated after the delete. With the envelope's ID (made first), that and
   * its time are kept for a while, so what they write naming it as `last`
   * shows after it (shownAt).
   */
  function stampIn(conv: string, id?: string): Promise<number> {
    return takeSentAt(
      db,
      conv,
      (last) => {
        const at = stamp();
        return carriesOn(last, at) ? { at: last.at + 1000, clock: Math.max(last.clock ?? last.at, at) } : { at, clock: at };
      },
      id,
    );
  }
  /**
   * The time one of their messages shows at here (its `at` on this device),
   * taken in at `t` (messageNow): by the second, as ours are dated, and those
   * of the same second in the order written or taken in (store.ts byTime).
   *
   * Its own time, but no earlier than what it shows they had, as shown here:
   * written after those, it shows after them, also when their clock is a
   * little behind ours. That's what it answers (`replyTo`); `last`, the
   * newest envelope of ours they took in, of any kind (a message, or a
   * receipt, reaction or edit of the last few we sent: store.ts, SENT_KEPT);
   * and their previous message (by their clock), so theirs keep their order.
   *
   * And no later than it arrived, which wins over the above: a fast clock
   * can't push it above newer ones, nor can it name something of ours dated
   * further ahead (a device clock that went back since, say). Reckoned on
   * this conversation's times, which a quick run of ours may have dated
   * ahead (stampIn): when it arrived counts as the last thing we sent there,
   * if that's later and what we send next carries on from it (carriesOn).
   * So it can show after those, and what we write next shows after it.
   */
  async function shownAt(conv: ConversationRecord, message: Message, t: number): Promise<number> {
    const now = Math.floor(t / 1000) * 1000;
    const last = await lastSent(db, conv.id);
    const arrived = carriesOn(last, now) ? last.at : now;
    let after = -Infinity;
    for (const id of new Set([message.last, message.replyTo])) {
      if (id === undefined) continue;
      const named = (await db.get('messages', [conv.id, id]))?.at ?? (await sentEnvelopeAt(db, conv.id, id));
      if (named !== undefined) after = Math.max(after, named);
    }
    if (conv.lastMessage && conv.lastMessage.at <= message.at) {
      const previous = await db.get('messages', [conv.id, conv.lastMessage.id]);
      if (previous) after = Math.max(after, previous.at);
    }
    return Math.min(Math.max(message.at, after), arrived);
  }
  const findKey = keyFinder(db);
  const transfer = deps.transfer ?? httpTransfer;
  const wait = deps.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const later =
    deps.later ??
    ((fn: () => void, ms: number) => {
      const timer = setTimeout(fn, ms);
      return () => clearTimeout(timer);
    });
  /** Set by stop(): background work (refillSoon, deleting uploads again) starts no more timers, and upkeep no more steps. */
  let stopped = false;
  /**
   * The server said the account holds all the mailboxes it may
   * (mailbox_limit). The pool isn't topped up meanwhile: every try would be
   * refused, and still count against the day's new mailboxes. Until a block
   * frees one, or the app starts again.
   */
  let atMailboxLimit = false;
  const isMailboxLimit = (err: unknown) => err instanceof ApiError && err.code === 'mailbox_limit';
  const nextRotation = () => now() + ROTATE_MIN + Math.floor(Math.random() * ROTATE_SPREAD);
  /** When a conversation whose link-key fetch failed may fetch again (Unix ms; refreshLinkKey). */
  const linkKeyRetryAt = new Map<string, number>();

  /**
   * Writes the first message to someone's link, starting a conversation.
   * onStored runs as soon as the conversation and message are stored, before
   * the (slower) delivery. Returns the conversation's ID (on this device)
   * once delivered.
   */
  async function startConversation(
    ref: LinkRef,
    bundle: Bundle,
    text: string,
    onStored?: (conv: string) => void | Promise<void>,
  ): Promise<string> {
    const { raw: linkKey } = await verifyBundle(ref, bundle, Math.floor(now() / 1000));
    const id = newLocalId();
    const myKey = await createConversationKey(db, id);
    const secret = await accountSecret(db);
    const conversation: ConversationRecord = {
      id,
      wire: newId(),
      role: 'sender',
      link: { id: ref.id, fingerprint: ref.fingerprint },
      label: await label(secret, 'link', utf8(ref.fingerprint)),
      peerKey: toBase64Url(linkKey),
      myKey: toBase64Url(myKey.publicKey),
      sendTo: bundle.mailbox,
      intro: bundle.mailbox,
      // Taken from the pool once the message shows.
      myMailbox: null,
      lastAt: now(),
      unread: 0,
      status: 'active',
      lastReceived: null,
      rotateAt: nextRotation(),
      linkCheckedAt: now(),
    };
    await putConversation(db, conversation);
    await write(conversation, { text }, undefined, () => onStored?.(id));
    return id;
  }

  /**
   * Writes a message (or sends a sticker) in a conversation. onStored runs as
   * soon as the message is stored (shown as sending), before delivery.
   */
  async function send(conv: string, content: string | { sticker: Sticker }, replyTo?: string, onStored?: () => void | Promise<void>): Promise<void> {
    const conversation = await getConversation(db, conv);
    if (!conversation) throw new Error('unknown conversation');
    await write(conversation, typeof content === 'string' ? { text: content } : content, replyTo, onStored);
  }

  async function write(
    conversation: ConversationRecord,
    content: { text: string } | { sticker: Sticker },
    replyTo?: string,
    onStored?: () => void | Promise<void>,
  ): Promise<void> {
    const conv = conversation.id;
    const id = newId();
    // Held until it's sent or failed, so no copy of the app takes it for stuck (failStuck).
    await withLock(sendingLock(conv, id), async () => {
      // Stored and shown first; everything slow happens after.
      const at = await stampIn(conv, id);
      const answer = replyTo ? { replyTo } : {};
      await addMessage(db, { id, conv, at, out: true, status: 'sending' }, { text: '', ...content, ...answer });
      // Shown now; its chat's place in the list may wait for a send of ours
      // still going out there.
      await onStored?.();
      await update(conv, (c) => withPreview(db, { ...c, lastAt: at, hidden: false }));
      await deliverMessage(conv, { kind: 'message', id, at, ...content, ...answer });
    });
  }

  /**
   * Sends one of our messages stored as sending, unless it was deleted
   * meanwhile, and marks it sent, or failed (and throws). Under its
   * sendingLock.
   */
  async function deliverMessage(conv: string, fields: Omit<Draft, 'conv' | 'reply' | 'last' | 'tag'> & { id: string }): Promise<void> {
    try {
      // Not if it was deleted meanwhile.
      await transmit(conv, fields, { still: () => stillSending(db, conv, fields.id) });
      // Unless their receipt came in first.
      await setMessageStatus(db, conv, fields.id, 'sent', 'sending');
    } catch (err) {
      if (err instanceof Cancelled) return;
      // Unless their receipt came in meanwhile.
      await setMessageStatus(db, conv, fields.id, 'failed', 'sending');
      throw err;
    }
    await noteAnswered(conv);
  }

  /**
   * One of ours was sent, or is about to be deleted: the chat counts as
   * answered from the first of ours sent (store.ts, answeredAt), kept now,
   * before that can go. Its failing fails neither the send nor the delete:
   * it's looked up again when the chat's attachments are.
   */
  async function noteAnswered(conv: string): Promise<void> {
    await answeredAt(db, conv).catch(() => {});
  }

  /**
   * Sends an attachment, with an optional caption. Like a message, it's
   * stored and shown first (as sending); then the file is encrypted and
   * uploaded, paid with media tokens, and the message carries its key.
   * Deleting it here (or its chat) before it goes out cancels it: nothing
   * is sent, and its upload, if it was made, is deleted.
   */
  async function sendMedia(
    conv: string,
    out: Outgoing,
    caption = '',
    replyTo?: string,
    onStored?: (id: string) => void | Promise<void>,
    onProgress?: (fraction: number) => void,
  ): Promise<void> {
    const conversation = await getConversation(db, conv);
    if (!conversation) throw new Error('unknown conversation');
    const id = newId();
    // Held until it's sent or failed, so no copy of the app takes it for stuck (failStuck).
    await withLock(sendingLock(conv, id), async () => {
      const at = await stampIn(conv, id);
      // The file with its message, in one transaction: never one without the other.
      await addMessage(db, { id, conv, at, out: true, status: 'sending', file: 'local' }, mediaBody(caption, replyTo, out.media), out.file);
      await onStored?.(id);
      await update(conv, (c) => withPreview(db, { ...c, lastAt: at, hidden: false }));
      await deliverMedia(conv, id, at, out, caption, replyTo, onProgress);
    });
  }

  /**
   * Sends one of ours again that wasn't sent (Send again; canResend): the
   * same message, with the same ID, now, at the end of the conversation,
   * paid like a new one. If it did go out before (its answer was lost, or
   * the app closed mid-send), the other side drops it as one it has, or
   * deleted. When it was first tried is kept (firstAt): sending it again,
   * and editing it, count from then. An attachment goes with the upload
   * kept for it, if that's fresh (uploadToReuse), so it isn't paid for
   * twice; any other is uploaded now from its file on this device. Under the
   * message's sendingLock, so two copies of the app don't both send (and pay
   * for) it; one that another copy sent meanwhile (or deleted) is quietly
   * left as it is.
   */
  function resend(conv: string, id: string, onStored?: () => void | Promise<void>, onProgress?: (fraction: number) => void): Promise<void> {
    return withLock(sendingLock(conv, id), async () => {
      const message = await getMessage(db, conv, id);
      if (!message || !canResend(message, messageNow()) || !(await getConversation(db, conv))) return;
      const { text, replyTo, media, sticker } = message;
      const uploaded = uploadToReuse(message, messageNow());
      const file = media && !uploaded ? await getMedia(db, conv, id) : undefined;
      if (media && !uploaded && !file) throw new Error('attachment missing');
      const at = await stampIn(conv, id);
      // Unless it was deleted meanwhile.
      if (!(await patchMessage(db, conv, id, 'failed', { status: 'sending', at, firstAt: message.firstAt ?? message.at }))) return;
      await onStored?.();
      // Only these two change, on the chat as it is then (under the send
      // lock), so a message that arrived meanwhile isn't undone.
      await update(conv, (c) => withPreview(db, { ...c, lastAt: at, hidden: false }));
      // A former upload, if any, stays: it may serve the first try.
      if (file) return deliverMedia(conv, id, at, { file, media: withoutUpload(media!) }, text, replyTo, onProgress);
      // A failure now says nothing of the first try: its upload stays, for
      // the other side to fetch if that one arrived.
      const content = sticker ? { sticker } : uploaded ? { ...(text ? { text } : {}), media: uploaded } : { text };
      await deliverMessage(conv, { kind: 'message', id, at, ...content, ...(replyTo ? { replyTo } : {}) });
    });
  }

  /**
   * Uploads a stored attachment and sends its message; marks it failed if
   * either fails. If the message was deleted meanwhile (here, or with its
   * chat), it stops quietly, with no error to show: before the upload, if
   * that's still waiting its turn, or after it, or once it failed; an upload
   * that was made is then deleted from the server. So is one whose message
   * failed before it could go out, or was refused outright
   * (refusedOutright); after any other failure it may have arrived, and its
   * upload stays, kept with its message and when it was made (uploadedAt).
   */
  async function deliverMedia(
    conv: string,
    id: string,
    at: number,
    out: Outgoing,
    caption: string,
    replyTo: string | undefined,
    onProgress?: (fraction: number) => void,
  ): Promise<void> {
    /** The upload, once paid for, and when: deleted if the message is. */
    let made: Media | undefined;
    let madeAt: number | undefined;
    /** Set once the message, naming the upload, may go out: from then on, only a refusal says it didn't. */
    let going = false;
    try {
      const media = await upload(
        out,
        () => stillSending(db, conv, id),
        (m) => {
          made = m;
          madeAt = messageNow();
        },
        onProgress,
      );
      // Checked and stored under the chat's send lock, which deleting it
      // takes too: it's either deleted before this, and not sent, or after
      // it was sent.
      await transmit(conv, { kind: 'message', id, at, ...(caption ? { text: caption } : {}), ...(replyTo ? { replyTo } : {}), media }, {
        still: async () => (going = await patchMessage(db, conv, id, 'sending', { media, uploadedAt: madeAt ?? messageNow() })),
      });
      await setMessageStatus(db, conv, id, 'sent', 'sending');
    } catch (err) {
      // Stopped before it went out with this upload, or deleted since (here,
      // or with its chat): the upload serves nothing.
      if (err instanceof Cancelled || !(await hasMessage(db, conv, id))) return deleteUploadsLater([made], true);
      // Nor if its message surely didn't go out: it failed before it could,
      // or was refused. Its message then names it no more, before it's
      // deleted: sent again, it's uploaded anew. One that may have arrived
      // (no answer, the server failing) stays, for the other side to fetch,
      // and goes with its message if that's sent again soon enough.
      const surely = !going || refusedOutright(err);
      const unnamed = !going || (surely && (await patchMessage(db, conv, id, 'sending', { status: 'failed', media: out.media })));
      if (surely && unnamed) await deleteUploadsLater([made], true);
      // Unless something marked it meanwhile (their receipt, another copy).
      await setMessageStatus(db, conv, id, 'failed', 'sending');
      throw err;
    }
    await noteAnswered(conv);
  }

  let uploading = 0;
  const waitingToUpload: (() => void)[] = [];
  /** Runs an upload once fewer than UPLOADS_AT_ONCE are running. */
  async function uploadSlot<T>(run: () => Promise<T>): Promise<T> {
    while (uploading >= UPLOADS_AT_ONCE) await new Promise<void>((resolve) => waitingToUpload.push(resolve));
    uploading++;
    try {
      return await run();
    } finally {
      uploading--;
      waitingToUpload.shift()?.();
    }
  }

  /**
   * Encrypts and uploads a file; returns the attachment with its upload ID,
   * key and delete secret, which onPaid also gets as soon as the server has
   * made the upload (before the PUT). Throws Cancelled, before paying for
   * anything, if `still` says its message is gone once its turn comes.
   */
  function upload(out: Outgoing, still: () => Promise<boolean>, onPaid: (media: Media) => void, onProgress?: (fraction: number) => void): Promise<Media> {
    // Its URL is asked for only when it can be used at once: it only starts
    // a PUT within a minute.
    return uploadSlot(async () => {
      if (!(await still())) throw new Cancelled();
      const key = newFileKey();
      const secret = crypto.getRandomValues(new Uint8Array(16));
      // Encrypted before asking where to put it, for the same reason.
      const body = await encryptFile(out.file, key);
      const tokens = await takeMediaTokens(Math.ceil(body.length / TOKEN_BYTES));
      const deleteHash = new Uint8Array(await crypto.subtle.digest('SHA-256', secret));
      let created: { id: string; url: string };
      try {
        created = await api.post('/media', { size: body.length, deleteHash: toBase64Url(deleteHash), tokens: tokens.map((t) => t.token) }, checkUpload);
      } catch (err) {
        // Unspent if uploads are paused (the server answers that before
        // spending any), or if the firewall turned the request away (the
        // server never saw it), and an upload names no mailbox, so using
        // them for another ties nothing anyone receives to this try.
        // Without an answer they may be spent: dropped, like those the
        // server refused.
        const away = turnedAway(err);
        if (away || isPaused(err)) for (const t of tokens) await returnToken(db, t.token, t.epoch, 'media');
        throw away ? new TurnedAway() : err;
      }
      const media = { ...out.media, id: created.id, k: toBase64Url(key), d: toBase64Url(secret) };
      onPaid(media);
      await put(created.id, created.url, body, secret, onProgress);
      return media;
    });
  }

  /**
   * PUTs a paid upload, trying again a few times if that fails. Tries again
   * cost no tokens: each asks the server, with the upload's delete secret,
   * for a fresh URL, or learns that the upload is stored already (an earlier
   * try wrote it and only its answer was lost). A URL writes only once, so a
   * 412 means the same.
   */
  async function put(id: string, first: string, body: Uint8Array<ArrayBuffer>, secret: Uint8Array, onProgress?: (fraction: number) => void): Promise<void> {
    let url: string | null = first;
    for (let tries = 1; ; tries++) {
      try {
        if (url === null) {
          // The server knows whether a try that seemed to fail wrote it
          // after all; if not, it gives a fresh URL.
          const next = await api.post(`/media/${id}/upload`, { secret: toBase64Url(secret) }, checkRenewal);
          if (next === 'uploaded') return;
          url = next;
        }
        await transfer.put(url, body, onProgress);
        return;
      } catch (err) {
        // It's there already: an earlier try wrote it.
        if (err instanceof TransferError && err.status === 412) return;
        // The bucket or the server out of reach (a TransferError is a
        // NetworkError too), or the server failing, uses up a try; a
        // refusal (no fresh URL) ends it, and so do paused uploads: the
        // operator doesn't resume them within these seconds.
        const again = err instanceof NetworkError || (err instanceof ApiError && err.status >= 500 && !isPaused(err));
        if (!again || tries >= PUT_TRIES) throw err;
      }
      url = null;
      await wait(PUT_RETRY_MS[tries - 1] ?? 0);
    }
  }

  /**
   * Fetches an attachment: downloads, decrypts and keeps it on this device.
   * A received one, or one of either side's that was cleared from this
   * device, or one that was broken. Fetching by itself (auto) takes only a
   * received one still to fetch: one cleared or broken meanwhile waits for
   * a tap. The upload stays, saved or not, until the recipient deletes the
   * message or the conversation, or it expires.
   *
   * Returns where the file is now: 'gone' if the server has no such upload
   * (expired, or deleted), or the message is no longer here (deleted while
   * its file downloaded); 'broken' if the bucket refuses it (S3 answers 403
   * or 404 for a file never uploaded, but also for a URL that expired
   * before it was used: a tap tries again, with a fresh URL), or if the
   * upload isn't what the message says (another size, or it doesn't decrypt
   * with the message's key). Throws if it may work later: the server or the
   * bucket out of reach, failing or busy, downloads paused, or the file
   * couldn't be stored.
   */
  function fetchMedia(conv: string, id: string, onProgress?: (fraction: number) => void, auto = false): Promise<NonNullable<MessageRecord['file']>> {
    return withLock(mediaLock(conv, id), async () => {
      const message = await getMessage(db, conv, id);
      if (!message?.media || !message.file) return 'gone';
      const from: MessageRecord['file'][] = auto ? ['remote'] : ['remote', 'cleared', 'broken'];
      if (!from.includes(message.file)) return message.file;
      const m = message.media as Media;
      const mark = async (file: 'gone' | 'broken') => {
        await setFile(db, conv, id, file);
        return file;
      };
      let url: string;
      try {
        url = await api.request('GET', `/media/${m.id}`, {}, checkUrl);
      } catch (err) {
        if (err instanceof ApiError && err.code === 'not_found') return mark('gone');
        throw err;
      }
      let upload: Uint8Array<ArrayBuffer>;
      try {
        upload = await transfer.get(url, uploadSize(m.s), onProgress);
      } catch (err) {
        if (err instanceof WrongSize || (err instanceof TransferError && (err.status === 403 || err.status === 404))) return mark('broken');
        throw err;
      }
      let file: Uint8Array<ArrayBuffer>;
      try {
        file = await decryptFile(upload, fromBase64Url(m.k), m.s);
      } catch {
        return mark('broken');
      }
      // Kept, and marked as here, only if its message still is: one deleted
      // while its file downloaded (here, or by their delete) is gone.
      return (await putMedia(db, conv, id, file, { ifMessage: true })) ? 'local' : 'gone';
    });
  }

  /**
   * Deletes attachments' uploads from the server, in the background: they go
   * on a list first, so a chat with many attachments disappears at once and
   * the rest is finished on the next start if the app closes halfway.
   */
  async function deleteUploadsLater(media: (LocalMedia | undefined)[], recent = false): Promise<void> {
    const items = media.flatMap((m) => (m?.id && m.d ? [{ id: m.id, d: m.d, ...(recent ? { recent: true as const } : {}) }] : []));
    if (items.length === 0) return;
    await queueUploadDeletes(db, items);
    void flushUploadDeletes();
  }

  let flushing: Promise<void> | null = null;
  /** Whether a flush was asked for while one ran (flushing): it then runs again, for what was queued too late for it. */
  let flushAgain = false;
  /**
   * Works through the uploads waiting to be deleted, up to
   * UPLOAD_DELETE_BATCH with each request (POST /media/delete), one request
   * at a time, pausing UPLOAD_DELETE_PAUSE_MS before each after the first.
   * One already gone counts as done; with the server unreachable, busy or
   * failing (or the bucket failing to delete some), the rest wait for the
   * next try (each start, and upkeep). A server without that route (older
   * than this app: it answers 405) is asked one upload at a time, several at
   * once, as before it. Once stopped (stop()), no more requests start.
   */
  function flushUploadDeletes(): Promise<void> {
    if (flushing) {
      flushAgain = true;
      return flushing;
    }
    flushing = (async () => {
      // Our own uploads, just made, that the server said it didn't know:
      // asked again later, not in this run.
      const deferred = new Set<string>();
      // What this flush learned of the server: whether it has POST
      // /media/delete, how many a request it takes, and whether a request
      // went already (the next waits first).
      const server: BatchServer = { batches: true, size: UPLOAD_DELETE_BATCH, sent: false };
      try {
        let reached: boolean;
        do {
          flushAgain = false;
          reached = await withLock('upload-deletes-flush', () => flushOnce(deferred, server));
        } while (flushAgain && reached);
      } finally {
        flushing = null;
      }
      if (deferred.size > 0 && !stopped) {
        later(() => {
          if (!stopped) void flushUploadDeletes();
        }, UPLOAD_DELETE_AGAIN_MS);
      }
    })();
    return flushing;
  }

  /** What a try at deleting uploads did: those done, those of ours to ask about again later, and whether to stop for now. */
  interface DeleteTry {
    done: string[];
    again: string[];
    stop: boolean;
  }

  /** What one flush has learned of the server's POST /media/delete (flushUploadDeletes). */
  interface BatchServer {
    /** Whether it has the route: false once it answered 405. */
    batches: boolean;
    /** How many uploads to send in a request: halved after a 400. */
    size: number;
    /** Whether a request went already: the next waits UPLOAD_DELETE_PAUSE_MS first. */
    sent: boolean;
  }

  /**
   * One run of flushUploadDeletes, holding its lock; returns false if it
   * stopped because the server couldn't be reached, was busy or failed, or
   * the app stopped (stop()).
   */
  async function flushOnce(deferred: Set<string>, server: BatchServer): Promise<boolean> {
    const pending = async () => (await pendingUploadDeletes(db)).filter((u) => !deferred.has(u.id));
    for (;;) {
      if (stopped) return false;
      let items = await pending();
      if (items.length === 0) return true;
      let tried: DeleteTry | null = null;
      if (server.batches) {
        // After the pause, the list as it is then.
        if (server.sent) {
          await wait(UPLOAD_DELETE_PAUSE_MS);
          if (stopped) return false;
          items = await pending();
          if (items.length === 0) return true;
        }
        server.sent = true;
        const batch = items.slice(0, server.size);
        const answer = await deleteBatch(batch);
        if (answer === 'too-many') {
          server.size = Math.max(1, Math.floor(batch.length / 2));
          continue;
        }
        if (answer === 'older') server.batches = false;
        else tried = answer;
      }
      tried ??= await deleteEach(items);
      await forgetUploadDeletes(db, tried.done);
      await triedUploadDeletes(db, tried.again);
      for (const id of tried.again) deferred.add(id);
      if (tried.stop) return false;
    }
  }

  /**
   * Deletes uploads with one request (POST /media/delete), which answers for
   * each: deleted, not_found (gone, as the single route answers it), or
   * failed (kept, for the next try). A 404 for the whole request is the
   * single route's not_found for each: the server has no attachments.
   * Returns 'older' for a server older than the route (405: GET /media/{id}
   * has its path), and 'too-many' when the server refuses that many at once
   * (400; it never has, but a later one might take fewer).
   */
  async function deleteBatch(batch: UploadDelete[]): Promise<DeleteTry | 'older' | 'too-many'> {
    let results: string[];
    try {
      results = await api.post('/media/delete', { items: batch.map((u) => ({ id: u.id, secret: u.d })) }, (v) => checkDeleteResults(v, batch.length));
    } catch (err) {
      if (err instanceof ApiError && err.status === 405) return 'older';
      if (err instanceof ApiError && err.status === 400 && batch.length > 1) return 'too-many';
      if (err instanceof ApiError && err.status === 404 && err.code === 'not_found') results = batch.map(() => 'not_found');
      else return { done: [], again: [], stop: true };
    }
    const tried: DeleteTry = { done: [], again: [], stop: false };
    batch.forEach((item, i) => {
      if (results[i] === 'deleted') tried.done.push(item.id);
      else if (results[i] === 'not_found') (item.recent ? tried.again : tried.done).push(item.id);
      // failed, or an answer this version doesn't know: kept for the next try.
      else tried.stop = true;
    });
    return tried;
  }

  /** Deletes uploads one per request (POST /media/{id}/delete), several at once: for a server without POST /media/delete. */
  async function deleteEach(items: UploadDelete[]): Promise<DeleteTry> {
    const tried: DeleteTry = { done: [], again: [], stop: false };
    let next = 0;
    const worker = async () => {
      while (!tried.stop && next < items.length) {
        const item = items[next++]!;
        try {
          await api.post(`/media/${item.id}/delete`, { secret: item.d }, checkObject);
          tried.done.push(item.id);
        } catch (err) {
          if (err instanceof ApiError && err.code === 'not_found') (item.recent ? tried.again : tried.done).push(item.id);
          else tried.stop = true;
        }
      }
    };
    await Promise.all(Array.from({ length: UPLOAD_DELETE_PARALLEL }, worker));
    return tried;
  }

  /**
   * Deletes the uploads of received attachments: their messages are being
   * deleted here. Ours stay, for the other side to fetch: deleting our own
   * message only for us leaves theirs as it is.
   */
  async function discardUploads(messages: { out: boolean; media?: LocalMedia }[]): Promise<void> {
    await deleteUploadsLater(messages.filter((m) => !m.out).map((m) => m.media));
  }

  /**
   * Edits one of our messages: a text message's text, or an attachment's
   * caption (which may become empty). Sent quietly, like a receipt, and kept
   * here once sent; their app shows the new text, marked edited. Only for a
   * day after sending (EDIT_WINDOW_MS); their app drops later edits too. Like
   * deleting for both sides, it relies on their app.
   */
  async function edit(conv: string, id: string, text: string): Promise<void> {
    const c = await getConversation(db, conv);
    const m = await getMessage(db, conv, id);
    if (!c || c.status !== 'active' || !m || !m.out || (m.status !== 'sent' && m.status !== 'seen') || m.sticker) {
      throw new Error('nothing to edit');
    }
    if ((text.trim() === '' && !m.media) || utf8(text).length > MAX_TEXT_BYTES) throw new Error('not a valid text');
    if (text === m.text) return;
    // As the app's menu counts it.
    if (!editable(m.firstAt ?? m.at, messageNow())) throw new Error('too late to edit');
    const envelope = newId();
    const at = await stampIn(conv, envelope);
    await transmit(conv, { kind: 'edit', id: envelope, at, edit: { to: id, text } });
    await setText(db, conv, id, text, at);
    await update(conv, async (c) => {
      const next = await withPreview(db, c, id);
      return next === c ? null : next;
    });
  }

  /**
   * Deletes one of our messages on both sides, as in Telegram: their app
   * deletes it too, whether they've opened it or not, its upload goes from
   * the server, and then it goes here. Sent quietly, like a receipt. Sent
   * first: if that fails, nothing is deleted, so it can be tried again. It
   * relies on their app doing so, as blocks do.
   */
  async function deleteForEveryone(conv: string, id: string): Promise<void> {
    const c = await getConversation(db, conv);
    const m = await getMessage(db, conv, id);
    if (!c || c.status !== 'active' || !m || !m.out || (m.status !== 'sent' && m.status !== 'seen')) {
      throw new Error('nothing to delete for both sides');
    }
    const envelope = newId();
    await transmit(conv, { kind: 'delete', id: envelope, at: await stampIn(conv, envelope), delete: [id] });
    await deleteUploadsLater([m.media]);
    await forget(conv, id);
  }

  /**
   * Seals and sends something in a conversation: a message, or a seen
   * receipt. One at a time per conversation, so the owner's first reply (or
   * first receipt) creates one key, and the first reply takes one mailbox.
   * `last` names the newest envelope of theirs taken in, unless options.last
   * names another of theirs (a delete of the whole conversation names their
   * newest message here). With options.still, a message of ours goes only
   * if that says, first thing under the lock, that it's still to be sent;
   * otherwise this throws Cancelled before anything is taken, and before
   * any token is shown to the server.
   */
  function transmit(
    conv: string,
    fields: Omit<Draft, 'conv' | 'reply' | 'last' | 'tag'>,
    options: { last?: string; still?: () => Promise<boolean> } = {},
  ): Promise<void> {
    return withLock(`send:${conv}`, async () => {
      if (options.still && !(await options.still())) throw new Cancelled();
      let c = await getConversation(db, conv);
      if (!c) throw new Error('unknown conversation');
      if (c.myKey === null || (c.lastReceived !== null && now() >= (c.rotateAt ?? 0))) {
        // A first key, or time for a new one. The new key goes out with this
        // message: nothing is sent just to rotate. Not before they've written
        // to us, since until then they know us by this key alone. The old key
        // stays until they've used the new one (receive).
        const key = await createConversationKey(db, c.id);
        c = { ...c, myKey: toBase64Url(key.publicKey), rotateAt: nextRotation() };
        await putConversation(db, c);
      }
      if (
        c.role === 'sender' &&
        c.lastReceived === null &&
        now() - (c.linkCheckedAt ?? 0) >= LINK_KEY_RECHECK &&
        now() >= (linkKeyRetryAt.get(c.id) ?? -Infinity)
      ) {
        c = await refreshLinkKey(c);
      }
      // A chat someone started through our link takes one of our mailboxes
      // only when we answer it. Receipts and deletes go without one (they
      // keep writing to the link meanwhile), so a flood of first messages we
      // only read or delete uses none of our mailboxes.
      if (c.myMailbox === null && fields.kind !== 'seen' && fields.kind !== 'delete') {
        let mailbox: string;
        try {
          mailbox = await takeMailbox(db, session);
        } catch (err) {
          if (err instanceof ApiError && err.code === 'rate_limited') throw new NoMailboxes();
          if (isMailboxLimit(err)) {
            atMailboxLimit = true;
            throw new MailboxLimit();
          }
          throw err;
        }
        // Left low: topped up at a random moment, not with a send.
        await refillSoon('pool');
        // In a chat someone started through our link, the link's intro
        // mailbox still counts until they've used this one (introUntil).
        c = { ...c, myMailbox: mailbox };
        await putConversation(db, c);
      }
      const myKey = await conversationKey(db, c.myKey!);
      const last = options.last ?? c.lastReceived;
      const draft: Draft = {
        ...fields,
        // The conversation's ID on the wire; c.id is this device's own.
        conv: c.wire,
        ...(c.myMailbox !== null ? { reply: c.myMailbox } : {}),
        ...(last ? { last } : {}),
      };
      if (c.role === 'sender') draft.tag = toBase64Url(await senderTag(await accountSecret(db), c.link.fingerprint));
      // Only messages trigger a Telegram notice for the other side, not
      // receipts or key updates.
      await deliver(c.sendTo, await sealMessage(draft, myKey, fromBase64Url(c.peerKey)), fields.kind !== 'message');
    });
  }

  /**
   * Changes a conversation as it's stored now, under the lock its sends and
   * receives hold: a change made from an older copy would undo theirs (a
   * mailbox or key a send just took, say), and the other side's messages
   * through that mailbox would then be dropped. Not for use while holding
   * that lock (`send:<id>`).
   */
  function update(conv: string, change: (c: ConversationRecord) => ConversationRecord | null | Promise<ConversationRecord | null>): Promise<void> {
    return withLock(`send:${conv}`, async () => {
      const c = await getConversation(db, conv);
      const next = c && (await change(c));
      if (next) await putConversation(db, next);
    });
  }

  /**
   * A conversation's former mailboxes, once it moves on from one of ours (to
   * another, or to none): the one it leaves still counts, until
   * MAILBOX_GRACE after something comes through the next one (receive), and
   * those whose time is up go.
   */
  function retire(c: ConversationRecord, left: string | null | undefined): Pick<ConversationRecord, 'formerMailboxes'> {
    const t = now();
    const kept = (c.formerMailboxes ?? []).filter((f) => (f.until === undefined || t < f.until) && f.id !== left);
    if (left) kept.push({ id: left });
    return { formerMailboxes: kept.slice(-MAX_FORMER_MAILBOXES) };
  }

  /**
   * Before they've answered, we write for their link's key. Links get a new
   * key weekly and old ones are deleted later, so fetch the current one if
   * ours is more than an hour old. If that fails, the one we have still
   * works for a while, and the fetch waits (LINK_KEY_RETRY_MS).
   */
  async function refreshLinkKey(c: ConversationRecord): Promise<ConversationRecord> {
    try {
      const bundle = await api.request('GET', `/links/${c.link.id}`, {}, checkBundle);
      const { raw } = await verifyBundle({ id: c.link.id, fingerprint: c.link.fingerprint }, bundle, Math.floor(now() / 1000));
      c = { ...c, peerKey: toBase64Url(raw), linkCheckedAt: now() };
      await putConversation(db, c);
      linkKeyRetryAt.delete(c.id);
    } catch {
      // Unreachable, turned away, replaced or revoked: keep what we have.
      linkKeyRetryAt.set(c.id, now() + LINK_KEY_RETRY_MS * (0.5 + Math.random() / 2));
    }
    return c;
  }

  /**
   * Reacts to a message in a conversation, theirs or ours, with one emoji; an
   * empty one takes our reaction back. Shown at once, and sent like a
   * receipt: quietly, so it triggers no notice. If sending fails, the
   * reaction goes back to what it was.
   */
  async function react(conv: string, id: string, emoji: string): Promise<void> {
    const c = await getConversation(db, conv);
    const target = await getMessage(db, conv, id);
    if (!c || c.status !== 'active' || !target) throw new Error('nothing to react to');
    if (emoji !== '' && !isReactionEmoji(emoji)) throw new Error('not an emoji');
    const before = target.reactions?.mine?.e ?? '';
    const envelope = newId();
    const at = await stampIn(conv, envelope);
    await setReaction(db, conv, id, 'mine', emoji, at);
    try {
      await transmit(conv, { kind: 'reaction', id: envelope, at, reaction: { to: id, e: emoji } });
    } catch (err) {
      await setReaction(db, conv, id, 'mine', before, await stampIn(conv));
      throw err;
    }
  }

  /** The markSeen running here for each conversation, and those it's to run once more for. */
  const seeing = new Map<string, Promise<void>>();
  const seeAgain = new Set<string>();

  /**
   * Opening a conversation: tells the other side, at once, which of their
   * messages we have now read, and clears the unread count. In one receipt,
   * however many there are: it names the newest (MAX_SEEN), and if there are
   * more, says the earlier ones were read too (`earlier`). So a chat flooded
   * with thousands costs one send, not one per MAX_SEEN. Versions without
   * `earlier` mark only those it names.
   *
   * One at a time per conversation, here and across copies of the app
   * (`seen:<id>`), so calls that overlap (the chat opening as messages
   * arrive) don't each send a receipt for the same messages. One asked for
   * while another runs makes it run once more after, for what came
   * meanwhile.
   */
  function markSeen(conv: string): Promise<void> {
    const running = seeing.get(conv);
    if (running) {
      seeAgain.add(conv);
      return running;
    }
    const done = (async () => {
      try {
        do {
          seeAgain.delete(conv);
          await withLock(`seen:${conv}`, () => seeOnce(conv));
        } while (seeAgain.has(conv));
      } finally {
        seeing.delete(conv);
        seeAgain.delete(conv);
      }
    })();
    seeing.set(conv, done);
    return done;
  }

  /** One run of markSeen, holding its lock. */
  async function seeOnce(conv: string): Promise<void> {
    const c = await getConversation(db, conv);
    if (!c) return;
    if (c.unread > 0) await update(conv, (current) => (current.unread > 0 ? { ...current, unread: 0 } : null));
    if (c.status !== 'active') return;
    const { ids: unseen, newest: named } = await unread(db, conv, MAX_SEEN);
    if (unseen.length === 0) return;
    // Left as received if this fails, so the next opening tries again.
    const envelope = newId();
    await transmit(conv, { kind: 'seen', id: envelope, at: await stampIn(conv, envelope), seen: named, ...(named.length < unseen.length ? { earlier: true as const } : {}) });
    await setStatuses(db, conv, unseen, 'read', 'received');
  }

  /**
   * Blocks a conversation, silently: our mailbox for it is discarded, so their
   * sends go nowhere, and for someone who wrote to our link their sender tag
   * is remembered, so new conversations they start through that link are
   * dropped too. Nobody is told. The keys stay, so it can be undone (unblock).
   */
  async function block(conv: string): Promise<void> {
    try {
      await blockNow(conv);
    } finally {
      // Blocked, or not (then the app tidies the name away): upkeep may look at it again.
      keepingNames.delete(conv);
    }
  }

  async function blockNow(conv: string): Promise<void> {
    const c = await getConversation(db, conv);
    if (!c) return;
    if (c.role === 'owner' && c.tag) await addBlockedTag(c.link.fingerprint, c.tag);
    // Under the chat's lock: anything of ours going out that takes a mailbox
    // (a message, an edit, a reaction, a key update) takes it first, and
    // that's the one discarded. Again if blocking is tried again.
    await update(conv, async (current) => {
      if (current.myMailbox) {
        for (let tries = 1; ; tries++) {
          try {
            await session.call('POST', `/mailboxes/${current.myMailbox}/discard`, undefined, checkObject);
            // One fewer: the pool may be topped up again.
            atMailboxLimit = false;
            break;
          } catch (err) {
            if (!(err instanceof ApiError && err.code === 'not_found')) throw err;
            // Gone already, or, if it was made a moment ago, not seen yet.
            if (tries === 2) break;
            await wait(BLOCK_RETRY_MS);
          }
        }
      }
      // Nothing more of theirs is taken in: in a chat we never answered,
      // edits waiting for their messages go (they count against the budget
      // such chats share).
      if (unanswered(current)) await dropPendingEdits(db, current.id);
      return { ...current, status: 'blocked', unread: 0 };
    });
  }

  /**
   * Gives a chat the user's own name and picture, or (null) takes them away:
   * stored with it here, never sent.
   */
  async function rename(conv: string, custom: ChatName | null): Promise<void> {
    const sealed = custom && (custom.name || custom.emoji) ? await sealChatName(db, conv, custom) : null;
    // Read again under the chat's lock: deleted (hidden) or blocked meanwhile, by another copy say, it's left as it is.
    await update(conv, ({ custom: _, ...current }) => (current.hidden || current.status === 'blocked' ? null : sealed ? { ...current, custom: sealed } : current));
  }

  /** Chats being deleted for both sides and then blocked (keepName): their names stay through it, upkeep or not. */
  const keepingNames = new Set<string>();

  /** In upkeep: a name the user gave a chat that's in neither list goes (a delete that stopped when the app closed, say). */
  async function forgetNames(): Promise<void> {
    for (const c of await listConversations(db)) if (c.custom && c.hidden && c.status !== 'blocked' && !keepingNames.has(c.id)) await tidyName(c.id);
  }

  /** Takes away the name the user gave a chat that's in neither list (deleted, not blocked): after a delete that stopped partway. */
  async function tidyName(conv: string): Promise<void> {
    keepingNames.delete(conv);
    await update(conv, ({ custom, ...current }) => (custom && current.hidden && current.status !== 'blocked' ? current : null));
  }

  /**
   * Undoes a block. Their sender tag is forgotten, so they can write through
   * our link again. Their app still writes to the mailbox we discarded, so
   * if we had one, we send them a quiet key update from a new mailbox (and,
   * if our key is gone, a new key): the conversation then carries on.
   * Whatever they sent while blocked is lost.
   */
  async function unblock(conv: string): Promise<void> {
    const c = await getConversation(db, conv);
    if (!c || c.status !== 'blocked') return;
    let tell = false;
    await update(conv, async (current) => {
      if (current.status !== 'blocked') return null;
      // A try that didn't get the key update out has left the discarded mailbox already.
      tell = current.unblocking === true || current.myMailbox !== null;
      if (current.unblocking || current.myMailbox === null) return null;
      // Blocks used to delete the conversation's keys: then a new one.
      const keyKept = current.myKey !== null && (await hasKey(db, current.myKey));
      return { ...current, myMailbox: null, myKey: keyKept ? current.myKey : null, unblocking: true, ...retire(current, current.myMailbox) };
    });
    // If this fails, it stays blocked, and unblocking again sends it.
    if (tell) {
      const envelope = newId();
      await transmit(c.id, { kind: 'key_update', id: envelope, at: await stampIn(c.id, envelope) });
    }
    if (c.role === 'owner' && c.tag) await removeBlockedTag(c.link.fingerprint, c.tag);
    // Deleted before (in neither list now): the name the user gave it goes too.
    await update(conv, ({ unblocking: _, ...current }) => {
      if (!current.hidden) return { ...current, status: 'active' };
      const { custom: _custom, ...rest } = current;
      return { ...rest, status: 'active' };
    });
  }

  /**
   * Deletes a conversation: its messages go, and it leaves the list. Its keys
   * and mailbox stay, so if either side writes again it comes back, as in
   * Telegram; block() is for never hearing from them again. Only from this
   * device, unless forBoth: then, first, the other side's app is told to
   * delete the whole conversation too (quietly, like a receipt), and our
   * attachments' uploads go from the server. If that can't be sent, nothing
   * is deleted. Like deleting a message for both, it relies on their app.
   *
   * On this device only, each message of theirs here is remembered as
   * deleted (a keyed hash), so it doesn't come back if it's delivered again;
   * anything of theirs not taken in yet still comes, and brings the
   * conversation back. For both sides, the delete names the newest of their
   * messages ever taken in (lastMessage) as `last`, so their app deletes the
   * messages of its own we had, by its own clock; here, everything of theirs
   * sent by then is gone for good (clearedBefore), as it is there. Either
   * way, reactions waiting for messages that can still come stay, and so do
   * edits, unless we never answered: they share a budget with all such
   * chats (and count against it), so they go.
   */
  async function remove(conv: string, forBoth = false, keepName = false): Promise<void> {
    // On this device only: everything here now.
    let upTo = { theirs: Infinity, ours: Infinity };
    let floor: number | undefined;
    if (forBoth) {
      const c = await getConversation(db, conv);
      if (!c || c.status !== 'active') throw new Error("can't delete for both sides");
      const newest = c.lastMessage ?? (await newestTheirs(db, conv));
      const envelope = newId();
      const at = await stampIn(conv, envelope);
      await transmit(conv, { kind: 'delete', id: envelope, at, all: true }, newest ? { last: newest.id } : {});
      await deleteUploadsLater((await attachmentsOf(db, (await listRecords(db, conv)).filter((m) => m.out && m.at <= at))).map((m) => m.media));
      // It covers theirs up to that one, ours up to now: whatever arrives
      // meanwhile stays, as it does on their side.
      upTo = { theirs: newest?.at ?? -Infinity, ours: at };
      floor = newest?.at;
    }
    await withLock(`send:${conv}`, async () => {
      const c = await getConversation(db, conv);
      if (!c) return;
      // Only the attachments' messages are opened: a flooded chat goes as fast as any.
      const going = (await listRecords(db, conv)).filter((m) => (m.out ? m.at <= upTo.ours : sentAt(m) <= upTo.theirs));
      await discardUploads(await attachmentsOf(db, going));
      // Where the user first wrote goes with the chat, in the same transaction.
      const { left, unread } = await clearMessages(db, conv, upTo, { forgetAnswered: true });
      const before = await getIds(db, conv);
      const editsBefore = await getPendingEdits(db, conv);
      let { c: kept, ids, edits } = await tidied(c, now(), before, editsBefore);
      // In a chat we never answered, edits waiting for messages still on
      // their way go too: if one comes, it shows as first written.
      if (unanswered(c) && edits.length > 0) edits = [];
      const secret = await accountSecret(db);
      if (floor !== undefined) {
        // Never lower: their delete of the whole conversation may have cleared it further.
        const cleared = Math.max(kept.clearedBefore ?? -Infinity, floor);
        const after = (x: { at: number }) => x.at > cleared;
        if (!edits.every(after)) edits = edits.filter(after);
        const reactions = kept.reactions?.filter(after);
        const { reactions: _r, lastMessage, ...rest } = kept;
        kept = {
          ...rest,
          clearedBefore: cleared,
          ...(reactions?.length ? { reactions } : {}),
          // Sent: no need to keep its ID and time. One newer, which came meanwhile, stays.
          ...(lastMessage && lastMessage.at > cleared ? { lastMessage } : {}),
        };
      } else if (!forBoth) {
        for (const m of going) {
          if (!m.out && couldCome(dayOf(sentAt(m)), now())) kept = drop(kept, ids, await idTag(secret, c.id, m.id), sentAt(m));
        }
      }
      // Ours: so their reactions or edits naming one aren't kept for later.
      for (const m of going) if (m.out && couldCome(dayOf(m.at), now())) dropMine(ids, await idTag(secret, c.id, m.id), m.at);
      // Out of the list, unless something came meanwhile. In neither list
      // then (not blocked), the name the user gave it goes too, unless it's
      // about to be blocked (keepName: a delete for both that also blocks).
      kept = await withPreview(db, { ...kept, unread, ...(left === 0 ? { hidden: true } : {}) });
      if (keepName) keepingNames.add(conv);
      if (left === 0 && kept.status !== 'blocked' && !keepName) {
        const { custom: _, ...rest } = kept;
        kept = rest;
      }
      await saveConversation(db, kept, ids, before, { now: edits, before: editsBefore });
    });
    // Nor is when we last sent something there kept, or what. Only after a
    // delete for both, its time stays: what we send there next must be
    // dated after it, and a quick run before it may have dated it well ahead
    // of the clock (stampIn).
    await forgetSentAt(db, conv, forBoth);
  }

  /** Deletes one message from this device only; the other side keeps theirs. */
  async function deleteHere(conv: string, id: string): Promise<void> {
    const m = await getMessage(db, conv, id);
    if (!m) return;
    await discardUploads([m]);
    await forget(conv, id);
  }

  /**
   * Deletes one message here, and remembers it as deleted by the user (a
   * keyed hash of its ID, not the ID): one of theirs then doesn't come back
   * if it's delivered again, and an edit or reaction for either side's isn't
   * kept for later. Read again under the chat's lock, like everything that
   * changes it: a second tap, or another copy, finds it gone and does nothing.
   */
  async function forget(conv: string, id: string): Promise<void> {
    await withLock(`send:${conv}`, async () => {
      const m = await db.get('messages', [conv, id]);
      if (!m) return;
      // Ours: noted first, so a chat from before where the user first wrote
      // was kept still counts as answered once it's gone.
      if (m.out) await noteAnswered(conv);
      await deleteMessage(db, conv, id);
      const c = await getConversation(db, conv);
      if (!c) return;
      const before = await getIds(db, conv);
      let { c: kept, ids } = await tidied(c, now(), before);
      const tag = await idTag(await accountSecret(db), c.id, id);
      // Theirs can come again until it's too old: by when it was sent. Ours
      // can't come again; only what names it can.
      if (m.out) dropMine(ids, tag, m.at);
      else kept = drop(kept, ids, tag, sentAt(m));
      if (!m.out && m.status === 'received' && kept.unread > 0) kept = { ...kept, unread: kept.unread - 1 };
      await saveConversation(db, await withPreview(db, kept), ids, before);
    });
  }

  /**
   * Remembers (in ids) a message of theirs the user deleted here. Past
   * MAX_DROPPED the oldest go, and then their messages up to the end of that
   * day (their clock) are dropped instead (droppedBefore).
   */
  function drop(c: ConversationRecord, ids: ConversationIds, tag: string, at: number): ConversationRecord {
    const { days, lost } = remember(ids.dropped, tag, at, MAX_DROPPED);
    ids.dropped = days;
    return lost === undefined ? c : { ...c, droppedBefore: Math.max(c.droppedBefore ?? -Infinity, endOf(lost)) };
  }

  /**
   * Remembers (in ids) one of the user's own messages deleted here, by our
   * clock's day: their reactions or edits naming it then aren't kept for
   * later. Past MAX_MINE the oldest go, and nothing is dropped by time for
   * it (our clock isn't theirs).
   */
  function dropMine(ids: ConversationIds, tag: string, at: number): void {
    ids.mine = remember(ids.mine, tag, at, MAX_MINE).days;
  }

  /**
   * A conversation and what it remembers by keyed hashes, as kept at `t`:
   * without what can no longer matter (replay.ts), and with the deletes
   * older versions kept by ID on the record moved into `gone` as keyed
   * hashes. `ids` is a copy: what changed in it is told apart from
   * `before` by identity (saveConversation). Likewise its pending edits,
   * without those too old for their message to come (the same array if
   * none is).
   */
  async function tidied(
    c: ConversationRecord,
    t: number,
    before: ConversationIds,
    editsBefore: PendingEdit[] = [],
  ): Promise<{ c: ConversationRecord; ids: ConversationIds; edits: PendingEdit[] }> {
    const ids: ConversationIds = { ...before };
    let next = c;
    if (c.deleted) {
      const { deleted, ...rest } = c;
      const secret = await accountSecret(db);
      for (const d of deleted) ids.gone = remember(ids.gone, await idTag(secret, c.id, d.id), d.at, MAX_GONE).days;
      next = rest;
    }
    for (const kind of ID_KINDS) {
      const kept = forgetOld(ids[kind], t);
      if (kept) ids[kind] = kept;
      else delete ids[kind];
    }
    const since = t - MAX_AGE;
    const edits = editsBefore.every((e) => e.at >= since) ? editsBefore : editsBefore.filter((e) => e.at >= since);
    return { c: tidy(next, t), ids, edits };
  }

  async function blockedTags(): Promise<Set<string>> {
    const value = await getMeta<unknown>(db, META_BLOCKED);
    return new Set(Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []);
  }

  function addBlockedTag(linkFingerprint: string, tag: string): Promise<void> {
    return withLock(META_BLOCKED, async () => {
      await putMeta(db, META_BLOCKED, [...(await blockedTags()), `${linkFingerprint}:${tag}`]);
    });
  }

  function removeBlockedTag(linkFingerprint: string, tag: string): Promise<void> {
    return withLock(META_BLOCKED, async () => {
      await putMeta(db, META_BLOCKED, [...(await blockedTags())].filter((t) => t !== `${linkFingerprint}:${tag}`));
    });
  }

  /**
   * Sends an envelope to a mailbox without logging in, paying with as many
   * send tokens as it costs (sendTokensFor).
   *
   * A token the server has seen with this envelope and mailbox is never
   * shown with any other send, even if the server didn't spend it (a send
   * refused for a cap, or one whose answer was lost): one token with two
   * sends would let the server tie them together, and so the mailboxes one
   * person writes to. Only trying this same send again, priced anew
   * (tokens_needed), shows them again; the rest are dropped, and the wallet
   * never gets them back.
   */
  async function deliver(mailbox: string, envelope: Uint8Array, quiet: boolean): Promise<void> {
    let needed = sendTokensFor(envelope.length);
    let dropped = 0;
    let repriced = false;
    /** Tokens this send showed the server, which didn't spend them: for trying it again only. */
    let shown: StoredToken[] = [];
    try {
      for (;;) {
        // Those shown already first, then fresh ones; any shown left over (a lower price) are dropped.
        const tokens = shown.splice(0, needed);
        shown = [];
        if (tokens.length < needed) tokens.push(...(await nextTokens(needed - tokens.length)));
        try {
          // One token as `token`, which every server version takes (one from
          // before sizes were priced refuses `tokens`); several as `tokens`.
          const paid = tokens.length === 1 ? { token: tokens[0]!.token } : { tokens: tokens.map((t) => t.token) };
          const body = { mailbox, envelope: toBase64Url(envelope), ...paid, ...(quiet ? { quiet: true } : {}) };
          await api.post('/send', body, checkObject);
          return;
        } catch (err) {
          // Tokens the server refuses (one spent, or too old) are dropped, all
          // that went with them; try others. More than once, but no more
          // than one send's worth: a wallet may still hold the spent tokens
          // of a send whose answer was lost, which an older version put back.
          if (err instanceof ApiError && err.code === 'invalid_token') {
            dropped += tokens.length;
            if (dropped <= MAX_SEND_TOKENS) continue;
            throw err;
          }
          // unknown_issuer_key: the server no longer holds this build's key
          // (it was replaced), so no token here would do; the user is told
          // to open the app again (app.ts, sendError).
          // Pay what the server asks, more or less, once, if it's no more
          // than an envelope can cost: the same envelope to the same
          // mailbox, with the tokens it saw (none was spent) and more if
          // needed. Otherwise, as after a cap or a lost answer, the tokens
          // are dropped.
          if (err instanceof ApiError && err.code === 'tokens_needed' && !repriced && err.needed !== undefined && err.needed !== needed && err.needed <= MAX_SEND_TOKENS) {
            repriced = true;
            needed = err.needed;
            shown = tokens;
            continue;
          }
          throw err;
        }
      }
    } finally {
      deps.onTokens?.();
      await refillSoon('send');
    }
  }

  /**
   * What runs low as it's used, and is fetched ahead: send tokens, media
   * tokens and the mailbox pool. Whether it's low, and what tops it up (each
   * looks again under its refill lock, so copies of the app that check at
   * once fetch one batch, not one each).
   */
  const supplies: Record<'send' | 'media' | 'pool', { low: () => Promise<boolean>; topUp: () => Promise<void> }> = {
    send: { low: async () => (await countTokens(db, issuer.keyId, Math.floor(now() / 1000))) < LOW_WATER, topUp },
    media: {
      low: async () => !!mediaIssuer && (await countTokens(db, mediaIssuer.keyId, Math.floor(now() / 1000), 'media')) < MEDIA_LOW_WATER,
      topUp: topUpMedia,
    },
    pool: { low: async () => !atMailboxLimit && (await poolSize(db)) < POOL_LOW, topUp: topUpPool },
  };
  /** The top-ups waiting to run (refillSoon), each with what cancels it. */
  const toppingUp = new Map<keyof typeof supplies, () => void>();

  /**
   * Once one runs low (below LOW_WATER send tokens, MEDIA_LOW_WATER media
   * tokens, or POOL_LOW mailboxes), tops it up at a random moment
   * TOP_UP_MIN_MS to TOP_UP_MIN_MS + TOP_UP_SPREAD_MS later, not with a send:
   * the server sees which account fetches when, and a fetch right before an
   * anonymous send would say whose it was. What's left meanwhile is enough
   * for two of the longest messages, an upload of 25 MiB, or a few new
   * chats; only more than that in one burst (a larger upload included: the
   * largest, 50 MiB, costs 51 media tokens), or a top-up that failed or
   * didn't run, has a send fetch first. Nothing once stopped (stop()): a
   * send still under way then starts no timer.
   */
  async function refillSoon(what: keyof typeof supplies): Promise<void> {
    if (stopped) return;
    try {
      if (!(await supplies[what].low()) || toppingUp.has(what) || stopped) return;
    } catch {
      return;
    }
    toppingUp.set(
      what,
      later(() => {
        toppingUp.delete(what);
        if (!stopped) void supplies[what].topUp().catch(() => {});
      }, TOP_UP_MIN_MS + Math.random() * TOP_UP_SPREAD_MS),
    );
  }

  /** Fetches a batch of send tokens if fewer than LOW_WATER are left. */
  async function topUp(): Promise<void> {
    if ((await countTokens(db, issuer.keyId, Math.floor(now() / 1000))) >= LOW_WATER) return;
    await fetchSendTokens(TOKEN_BATCH, LOW_WATER);
    deps.onTokens?.();
  }

  /** Fetches a batch of media tokens if fewer than MEDIA_LOW_WATER are left. */
  async function topUpMedia(): Promise<void> {
    if (!mediaIssuer) return;
    const seconds = Math.floor(now() / 1000);
    if ((await countTokens(db, mediaIssuer.keyId, seconds, 'media')) >= MEDIA_LOW_WATER) return;
    await refillTokens(db, session, mediaIssuer, MEDIA_BATCH, seconds, 'media', MEDIA_LOW_WATER);
  }

  /** Adds mailboxes to the pool if fewer than POOL_LOW are left, and the account may have more. */
  async function topUpPool(): Promise<void> {
    if (atMailboxLimit || (await poolSize(db)) >= POOL_LOW) return;
    try {
      await refillPool(db, session, POOL_REFILL, POOL_LOW);
    } catch (err) {
      // Not a failure: there's nothing to do until a block frees one.
      if (!isMailboxLimit(err)) throw err;
      atMailboxLimit = true;
    }
  }

  /**
   * Fetches a batch of send tokens, `count` or more, or the day's last few
   * if fewer are left (batchFor); with `below`, only if fewer than that are
   * here once it holds the wallet's lock. Throws NoTokens once the day's are
   * used up.
   */
  async function fetchSendTokens(count: number, below?: number): Promise<void> {
    const seconds = Math.floor(now() / 1000);
    const batch = await batchFor(db, Math.max(TOKEN_BATCH, count), seconds);
    if (batch < 1) throw new NoTokens();
    try {
      await refillTokens(db, session, issuer, batch, seconds, 'send', below);
    } catch (err) {
      // The day's tokens are used up.
      if (err instanceof ApiError && err.code === 'rate_limited') throw new NoTokens();
      throw err;
    }
  }

  /** Takes the media tokens an upload costs, fetching more if the wallet runs short. */
  async function takeMediaTokens(count: number): Promise<StoredToken[]> {
    if (!mediaIssuer) throw new NoTokens();
    const seconds = () => Math.floor(now() / 1000);
    const taken: StoredToken[] = [];
    try {
      let refilled = false;
      while (taken.length < count) {
        const token = await takeToken(db, mediaIssuer.keyId, seconds(), 'media');
        if (token) {
          taken.push(token);
          refilled = false;
          continue;
        }
        // A refill that brought nothing: give up rather than ask again.
        if (refilled) throw new NoTokens();
        // Out of tokens: fetching right before an upload is a timing hint.
        // The wallet is refilled well ahead (maintain(), refillSoon()), but
        // only to what a 25 MiB file costs, at least: a larger upload (the
        // largest costs 51) can still find it short. Not if, by then,
        // another upload's refill has brought what this one needs.
        try {
          const needed = count - taken.length;
          await refillTokens(db, session, mediaIssuer, Math.min(MAX_BATCH, Math.max(MEDIA_BATCH, needed)), seconds(), 'media', needed);
        } catch (err) {
          // The day's media tokens are used up.
          if (err instanceof ApiError && err.code === 'rate_limited') throw new NoTokens();
          throw err;
        }
        refilled = true;
      }
    } catch (err) {
      for (const t of taken) await returnToken(db, t.token, t.epoch, 'media');
      throw err;
    }
    await refillSoon('media');
    return taken;
  }

  /** Takes the send tokens a send costs, fetching more if the wallet has fewer. */
  async function nextTokens(count: number): Promise<StoredToken[]> {
    const seconds = () => Math.floor(now() / 1000);
    let tokens = await takeTokens(db, issuer.keyId, count, seconds());
    if (!tokens) {
      // Too few: fetching right before a send is a timing hint, but the
      // wallet is normally refilled well ahead (maintain(), refillSoon()),
      // with twice what the longest message costs. Not if, by then,
      // another send's refill has brought what this one needs.
      await fetchSendTokens(count, count);
      tokens = await takeTokens(db, issuer.keyId, count, seconds());
    }
    if (!tokens) throw new NoTokens();
    return tokens;
  }

  /**
   * Until when (Unix ms) the inbox isn't fetched: the server said this
   * device fetched too much for now (rate_limited), or for today
   * (daily_limit). And the longest that pause can be: one longer means the
   * clock was set back since, and it's over.
   */
  let fetchPausedUntil = 0;
  let fetchPauseMax = 0;
  /** The sync for when the pause ends (onResume). */
  let resumeTimer: ReturnType<typeof setTimeout> | undefined;
  /**
   * The walk through the inbox under way, if a sync stopped partway: where
   * it goes on (`after`), where this pass began (`origin`, null: the
   * start), and whether it has gone round past the end to the start again,
   * up to `origin` (`round`).
   */
  let walk: { after: string | null; origin: string | null; round: boolean } | null = null;
  /** Items confirmed lately: ID → when (Unix ms), oldest first. */
  const confirmed = new Map<string, number>();
  /** Pages received but not confirmed yet (the server couldn't take them then): their IDs, and when they were listed, oldest first. */
  const unconfirmed: { ids: string[]; at: number }[] = [];
  const pending = new Set<string>();

  /**
   * Fetches, opens and stores new messages and receipts, then confirms them.
   * Returns how many changed something shown: new messages, seen receipts
   * that marked ours, ends.
   *
   * A sync walks the inbox a page at a time, at most MAX_INBOX_PAGES; the
   * next one carries on where it stopped, so items behind many others (or
   * behind old ones the server skips) are reached in the end. A walk that
   * starts partway goes round to the start once, up to where it started,
   * for what arrived before. What the server can't confirm now is kept and
   * confirmed later; once MAX_PENDING wait, the walk stops, so nothing is
   * read again and again before it's confirmed. Items that can't be taken
   * in yet (NotYet) stay unconfirmed, and the walk goes past them. With
   * `until` (Unix ms, now()'s clock), no page is fetched from then on; with
   * `pages`, no more than that many pages: the next sync carries on
   * (partway).
   */
  function sync(options: { until?: number; pages?: number } = {}): Promise<number> {
    return withLock('messaging-sync', async () => {
      let received = 0;
      unresolved = new Map();
      const busy = new Set<string>();
      try {
        await confirmLater();
        if (paused()) {
          scheduleResume();
          return received;
        }
        const w = walk ?? { after: null, origin: null, round: false };
        // Resumed partway: this pass goes round to here.
        if (!w.round) w.origin = w.after;
        walk = w;
        const pages = Math.min(MAX_INBOX_PAGES, options.pages ?? MAX_INBOX_PAGES);
        for (let page = 0; page < pages && pending.size < MAX_PENDING; page++) {
          if (options.until !== undefined && now() >= options.until) break;
          const path: string = w.after ? `/inbox?after=${w.after}` : '/inbox';
          let listed: ReturnType<typeof checkInbox>;
          try {
            listed = await session.call('GET', path, undefined, checkInbox);
          } catch (err) {
            if (!(err instanceof ApiError && (err.code === 'rate_limited' || err.code === 'daily_limit'))) throw err;
            // The rest waits: the next sync goes on with this page.
            pause(err.code === 'daily_limit');
            return received;
          }
          const listedAt = now();
          const { items, more, next } = listed;
          // Confirmed lately, or waiting to be: listed again, nothing to do.
          const fresh = items.filter((i) => !confirmed.has(i.id) && !pending.has(i.id));
          const held = new Set<string>();
          for (const item of fresh) {
            try {
              if (await receive(item, busy)) received++;
            } catch (err) {
              if (!(err instanceof NotYet)) throw err;
              held.add(item.id);
            }
          }
          // Confirmed whether or not they opened: what we can't open now we
          // never will. Except those that can't be judged yet: they wait,
          // unconfirmed, and the walk goes on past them (a later one takes
          // them in).
          const done = fresh.filter((i) => !held.has(i.id)).map((i) => i.id);
          if (done.length > 0) await confirm(done, listedAt);
          if (more && next) {
            // Back where this pass began, having gone round: the rest was walked already.
            if (w.round && w.origin !== null && next >= w.origin) {
              walk = null;
              break;
            }
            // A page can be empty and still have more after it (old envelopes the server skips).
            w.after = next;
          } else if (more && done.length > 0) {
            // A server that gives no `next`: from the start again, without
            // what was confirmed. Not for a page of only what waits, which
            // would come again the same.
            w.after = null;
          } else if (w.round || w.origin === null) {
            // The end.
            walk = null;
            break;
          } else {
            // Round to the start, for what arrived before where it began.
            w.round = true;
            w.after = null;
          }
        }
      } catch (err) {
        // The next sync starts from the start, not again where this failed.
        walk = null;
        // What was stored before is still news.
        throw received > 0 ? new SyncFailed(received, err) : err;
      } finally {
        // Once each chat that was busy is free, the app syncs again for what waits.
        for (const id of busy) void withLock(`send:${id}`, async () => {}).then(() => deps.onWaiting?.());
      }
      return received;
    });
  }

  /**
   * Confirms a page's IDs, listed at `at`. Those whose delete failed
   * (`retry`) are kept for the next sync. If the request fails, they're
   * kept too (a network error, or the server's: 5xx, 429), unless the
   * server refused them for good (any other 4xx: IDs it no longer takes,
   * say after its key changed): then they're dropped, and their items are
   * listed again under new IDs. Throws what went wrong, except that refusal.
   */
  async function confirm(ids: string[], at: number): Promise<void> {
    let retry: string[];
    try {
      ({ retry } = await session.call('POST', '/ack', { ids }, checkAck));
    } catch (err) {
      const forGood = err instanceof ApiError && err.status >= 400 && err.status < 500 && err.status !== 429;
      if (!forGood) keep(ids, at);
      if (forGood && err.code === 'bad_request') return;
      throw err;
    }
    rememberConfirmed(ids.filter((id) => !retry.includes(id)));
    if (retry.length > 0) keep(retry, at);
  }

  /**
   * Confirms what earlier syncs couldn't, oldest first: only what was
   * waiting when it started, so what fails again waits for the next sync
   * rather than going straight back. IDs too old for the server go: their
   * items are listed again under new ones.
   */
  async function confirmLater(): Promise<void> {
    const batches = unconfirmed.splice(0);
    for (const batch of batches) batch.ids.forEach((id) => pending.delete(id));
    for (let i = 0; i < batches.length; i++) {
      const batch = batches[i]!;
      if (batch.at < now() - UNCONFIRMED_FOR_MS) continue;
      try {
        await confirm(batch.ids, batch.at);
      } catch (err) {
        for (const rest of batches.slice(i + 1)) keep(rest.ids, rest.at);
        throw err;
      }
    }
  }

  function keep(ids: string[], at: number): void {
    unconfirmed.push({ ids, at });
    ids.forEach((id) => pending.add(id));
    // Bounded: the oldest go, and are listed and confirmed again later.
    while (pending.size > MAX_CONFIRMED && unconfirmed.length > 1) dropOldest();
  }

  /** Forgets the oldest batch waiting to be confirmed. */
  function dropOldest(): void {
    unconfirmed.shift()?.ids.forEach((id) => pending.delete(id));
  }

  /** Pauses fetching: for a minute or so, or, past the day's limit, until the next UTC day. */
  function pause(daily: boolean): void {
    if (daily) {
      fetchPausedUntil = (Math.floor(now() / DAY) + 1) * DAY + Math.random() * 60_000;
      fetchPauseMax = DAY + 60_000;
    } else {
      fetchPausedUntil = now() + SYNC_PAUSE_MS * (1 + Math.random());
      fetchPauseMax = 2 * SYNC_PAUSE_MS;
    }
    clearResume();
    scheduleResume();
  }

  function paused(): boolean {
    const left = fetchPausedUntil - now();
    return left > 0 && left <= fetchPauseMax;
  }

  /** Syncs when the pause ends, for what it held back: pushes that came meanwhile weren't acted on. */
  function scheduleResume(): void {
    if (!deps.onResume || resumeTimer !== undefined || !paused()) return;
    resumeTimer = setTimeout(
      () => {
        resumeTimer = undefined;
        deps.onResume?.();
      },
      fetchPausedUntil - now(),
    );
  }

  function clearResume(): void {
    clearTimeout(resumeTimer);
    resumeTimer = undefined;
  }

  /**
   * Stops the timers a pause, low supplies and uploads still to delete set:
   * the app no longer syncs or sends (signed out, or the engine replaced).
   * Work still under way then starts no new ones (stopped).
   */
  function stop(): void {
    stopped = true;
    clearResume();
    for (const cancel of toppingUp.values()) cancel();
    toppingUp.clear();
  }

  function rememberConfirmed(ids: string[]): void {
    const t = now();
    for (const id of ids) confirmed.set(id, t);
    for (const [id, at] of confirmed) {
      if (at >= t - CONFIRMED_FOR_MS && confirmed.size <= MAX_CONFIRMED) break;
      confirmed.delete(id);
    }
  }

  /**
   * Handles one inbox item; returns whether it changed anything shown (a new
   * message, a receipt, an end). Throws NotYet for one to leave in the inbox:
   * its chat is busy (added to busy), or its link can't be asked now.
   */
  async function receive(item: InboxItem, busy: Set<string>): Promise<boolean> {
    let message: Message;
    let keyId: Uint8Array;
    try {
      ({ message, keyId } = await openMessage(fromBase64Url(item.envelope), findKey));
    } catch {
      return false;
    }
    const entry = await lookupKey(db, keyId);
    // By the clock messages are dated by, as ours are: what comes in is set
    // against what we sent.
    const t = messageNow();
    if (!entry || message.at < t - MAX_AGE || message.at > t + DAY) return false;

    // Which conversation it belongs to comes from how it reached us: the key
    // it was written for, and the mailbox it came through (the server says
    // which). Never from its IDs alone: those are the other side's choice, so
    // the same ID in any other conversation on this device must change
    // nothing. And through any mailbox but its key's own, it's dropped like
    // one we can't open: else whoever knows one of our keys could leave
    // envelopes in suspects' mailboxes and watch which one is taken in.
    let local: string;
    let fresh: ConversationRecord | undefined;
    /** What came for a new conversation before its first message (keepEarly), oldest first. */
    let early: Message[] = [];
    if (entry.link) {
      // Written for our link's key: only through that link's intro mailbox.
      if (item.mailbox !== (entry.link.mailbox ?? (await introOf(entry.link.id)))) return false;
      // A new conversation, or more from a sender we haven't answered yet
      // (whose key can't change meanwhile). Only a conversation through this
      // link, with this ID, from this key, counts.
      const found = await findLinkConversation(db, entry.link.id, message.conv, message.from);
      if (found) {
        local = found.id;
        // Kept aside for it and not taken in yet (a try that failed
        // halfway): first. Nothing to read if nothing is kept aside.
        early = await earlyFor(db, entry.link.id, message.conv, message.from, t - MAX_AGE);
      } else {
        if (!message.reply) return false;
        // A new conversation from a person we blocked through this link.
        // By the link's fingerprint, which a replaced link keeps.
        if (message.tag && (await blockedTags()).has(`${entry.link.fingerprint}:${message.tag}`)) return false;
        if (message.kind !== 'message') {
          // Only a message starts a conversation. An edit, reaction or
          // delete that overtook it is kept aside (a few, for a while:
          // keepEarly) and taken in when it comes; anything else means
          // nothing without it.
          if (message.kind === 'edit' || message.kind === 'reaction' || message.kind === 'delete') await keepEarly(db, entry.link.id, message, t - MAX_AGE);
          return false;
        }
        early = await earlyFor(db, entry.link.id, message.conv, message.from, t - MAX_AGE);
        const secret = await accountSecret(db);
        fresh = {
          id: newLocalId(),
          wire: message.conv,
          role: 'owner',
          link: { id: entry.link.id, fingerprint: entry.link.fingerprint },
          // Where they write until they hear of a mailbox of ours.
          intro: item.mailbox,
          // Senders who don't send a tag (modified clients) are named by their key.
          label: await label(secret, 'anon', fromBase64Url(message.tag ?? message.from)),
          peerKey: message.from,
          firstKey: message.from,
          myKey: null,
          sendTo: message.reply,
          myMailbox: null,
          lastAt: 0,
          unread: 0,
          status: 'active',
          lastReceived: null,
          ...(message.tag ? { tag: message.tag } : {}),
          // Out of the list until the message shows: one deleted (or
          // cleared) before it came is dropped, and leaves it empty.
          hidden: true,
        };
        local = fresh.id;
      }
    } else if (entry.conv) {
      local = entry.conv;
    } else {
      return false;
    }
    // The rest reads and writes the conversation under the lock our sends in
    // it hold: else a reply going out meanwhile (taking a mailbox and a key)
    // would be undone by this writing back what it read before. If a send
    // holds it now, this waits for the next sync rather than holding up
    // everything else coming in.
    const taken = await withLockIfFree(`send:${local}`, () => takeIn(item, message, entry, t, local, fresh, early));
    if (taken) return taken.value;
    busy.add(local);
    throw new NotYet();
  }

  /**
   * Takes an envelope into its conversation (receive), under that
   * conversation's send lock. A message that starts one (fresh) first takes
   * in, in order, what came for it before (early): as if the conversation
   * had been there, so it's dropped if they deleted it, and shows edited or
   * reacted to. So does anything for one that has started, if something is
   * still kept aside for it (a try that failed halfway): what was taken in
   * already is dropped as taken in.
   */
  async function takeIn(
    item: InboxItem,
    message: Message,
    entry: KeyEntry,
    t: number,
    local: string,
    fresh?: ConversationRecord,
    early: Message[] = [],
  ): Promise<boolean> {
    // A new conversation is stored first, out of the list (hidden), so its
    // first message is never kept without it: if taking it in stops
    // halfway, the envelope, delivered again, finds this one.
    if (fresh) await saveConversation(db, fresh);
    if (early.length > 0) {
      for (const e of early) await takeIn(item, e, entry, t, local);
      await forgetEarly(db, t - MAX_AGE, { link: entry.link!.id, wire: message.conv, from: message.from });
      fresh = undefined;
    }
    let conv: ConversationRecord;
    if (fresh) {
      conv = fresh;
    } else {
      const found = await getConversation(db, local);
      if (!found) {
        // One through our link that upkeep let go after receive found it
        // (forgetEmpty): this waits for the next sync, which starts it anew.
        if (entry.link) throw new NotYet();
        return false;
      }
      if (entry.link) {
        // More from a sender we haven't answered yet: from the same key.
        if (found.peerKey !== message.from) return false;
      } else if (found.wire !== message.conv || !(await cameThrough(found, item.mailbox))) {
        // Written for our conversation key, which only the other side knows:
        // only through that conversation's mailbox.
        return false;
      }
      conv = found;
    }
    // Nothing more from a blocked conversation.
    if (conv.status === 'blocked') return false;
    const secret = await accountSecret(db);
    const tagOf = (id: string) => idTag(secret, conv.id, id);
    const tag = await tagOf(message.id);
    const before = await getIds(db, conv.id);
    // Taken in already: delivered again (by a server that kept it, or a
    // stale inbox read), maybe to another copy of the app. Or a message this
    // conversation has (from before envelopes taken in were remembered).
    // Dropped before anything changes. Not for one out of the list, which has
    // no messages: one there was stored by a try that stopped before the
    // conversation was written, and this takes it in again.
    if (remembers(before.applied, tag) || (!conv.hidden && (await hasMessage(db, conv.id, message.id)))) return false;
    if (entry.conv && entry.pub === conv.myKey) {
      // They have our current key, so they no longer write to older ones:
      // those go once anything written to them has expired from the inbox.
      const { id: local, myKey: current } = conv;
      await scheduleKeyDeletion(db, (e) => e.conv === local && e.pub !== current, now() + KEY_RETENTION_MS);
    }
    if (item.mailbox === conv.myMailbox) {
      // Likewise, they write to our current mailbox: the ones they wrote to
      // before (the link's, or a former one of ours) count until what they
      // wrote there can no longer be waiting.
      const until = t + MAILBOX_GRACE;
      if (conv.role === 'owner' && conv.introUntil === undefined) conv = { ...conv, introUntil: until };
      if (conv.formerMailboxes?.some((f) => f.until === undefined)) {
        conv = { ...conv, formerMailboxes: conv.formerMailboxes.map((f) => (f.until === undefined ? { ...f, until } : f)) };
      }
    }

    // Remembered as taken in until it's too old to come again (by its `at`).
    let ids: ConversationIds;
    let edits: PendingEdit[];
    const editsBefore = fresh ? [] : await getPendingEdits(db, conv.id);
    ({ c: conv, ids, edits } = await tidied(conv, t, before, editsBefore));
    ids.applied = remember(ids.applied, tag, message.at, MAX_APPLIED).days;
    if (!conv.newest && !conv.hidden) {
      // Kept from before the newest was (older versions set lastReceived
      // from any kind, in the order taken in): start from their newest
      // message here. Not in one out of the list: it has no messages but
      // one a try that stopped halfway stored, this one, which must count
      // as newer.
      const start = await newestTheirs(db, conv.id);
      if (start) conv = { ...conv, newest: { at: start.at, tag: await tagOf(start.id) } };
    }
    const cleared = conv.clearedBefore ?? -Infinity;
    // Theirs sent by then are dropped: cleared for both sides, or (only past
    // what's remembered one by one) deleted here.
    const floor = Math.max(cleared, conv.droppedBefore ?? -Infinity);
    // Deleted one by one: by them, or by the user here.
    const deleted = (t: string) => remembers(ids.gone, t) || remembers(ids.dropped, t) || remembers(ids.mine, t);
    const dropped = message.kind === 'message' && (deleted(tag) || message.at <= floor);
    // Only the newest envelope of theirs says which key they write from and
    // where we write to: one that comes late or again mustn't move us back.
    // A message dropped (below) came before what deleted or cleared it, so
    // it isn't newer than that one even when both are from the same second.
    // A chat we started from before the link's intro mailbox was kept on it:
    // nothing of theirs was taken in yet, so that's still where we write.
    if (conv.role === 'sender' && conv.intro === undefined && conv.lastReceived === null) conv = { ...conv, intro: conv.sendTo };
    if (isNewer(message.at, tag, conv.newest) && !(dropped && message.at === conv.newest?.at)) {
      conv = { ...conv, peerKey: message.from, sendTo: message.reply ?? conv.sendTo, lastReceived: message.id, newest: { at: message.at, tag } };
    } else if (message.reply && conv.role === 'sender' && conv.intro !== undefined && conv.sendTo === conv.intro) {
      // Except their first mailbox, which moves us nowhere back: we still
      // write to the link, as they gave none. Their first reply is dated
      // when written and may go out after a receipt dated later, which has
      // none (transmit); taken in after it, it's the one that names theirs.
      // Left on the link, our messages would be lost once it's replaced.
      conv = { ...conv, sendTo: message.reply };
    }
    // Anything of ours it names, they had by its time (their clock): what a
    // delete of the whole conversation from then on takes of ours (below).
    const read = new Set(message.kind === 'seen' ? (message.seen ?? []) : []);
    const named = [...read, ...[message.last, message.replyTo, message.reaction?.to].filter((id): id is string => id !== undefined)];
    const had = await noteHad(db, conv.id, named, message.at, read);
    let changed = false;
    let clear = false;
    /** One of their messages whose text changed: the preview is sealed again if it's the newest. */
    let touched: string | undefined;
    /** Set when an edit is kept for a message still on its way: when it came (our clock). */
    let editCame: number | undefined;
    if (dropped) {
      // Deleted before it got here: by them for both sides (their delete
      // came first), here, or with the whole conversation after it was sent.
    } else if (message.kind === 'delete' && message.all) {
      // They deleted the whole conversation for both sides, at its `at`: what
      // was sent by then goes here too (below), and anything of theirs from
      // by then that comes later is dropped. One from no later than a time
      // it's already cleared to has nothing more to take.
      if (message.at > cleared) {
        conv.clearedBefore = message.at;
        // Their app names in `last` the newest of ours it had: nothing of
        // ours newer than that was theirs before the delete, whatever a
        // receipt of theirs dated before it says (their clock may have been
        // set back since).
        const named = message.last ? await db.get('messages', [conv.id, message.last]) : undefined;
        // When we took it in, by our times: what we wrote by then may be
        // dated ahead (stampIn), so no earlier than the last thing we sent
        // there. After a run went past MAX_RUN_LEAD_MS and back to the clock,
        // that may stay ahead of what we write for up to ten minutes: it
        // only bounds what a late receipt of theirs can take of ours.
        const here = Math.max(t, (await lastSent(db, conv.id))?.at ?? -Infinity);
        conv.theirClear = { upTo: message.at, here, ...(named?.out ? { ours: named.at } : {}) };
        clear = true;
      }
    } else if (message.kind === 'message' && (message.text || message.media || message.sticker)) {
      const at = await shownAt(conv, message, t);
      await addMessage(
        db,
        {
          id: message.id,
          conv: conv.id,
          at,
          // Shown at another time than theirs: when they sent it, by their clock.
          ...(message.at !== at ? { sent: message.at } : {}),
          out: false,
          status: 'received',
          ...(message.media ? { file: 'remote' as const } : {}),
        },
        {
          text: message.text ?? '',
          ...(message.replyTo ? { replyTo: message.replyTo } : {}),
          ...(message.media ? { media: message.media } : {}),
          ...(message.sticker ? { sticker: message.sticker } : {}),
        },
      );
      conv.unread += 1;
      conv.lastAt = Math.max(conv.lastAt, at);
      // The newest of theirs taken in (from before it was kept: their newest
      // here); of those sent in the same second, the last taken in.
      const newest = conv.lastMessage ?? (await newestTheirs(db, conv.id));
      if (!newest || message.at >= newest.at) conv.lastMessage = { at: message.at, id: message.id };
      else if (!conv.lastMessage) conv.lastMessage = newest;
      // Something new brings a deleted conversation back.
      conv.hidden = false;
      changed = true;
      // An edit of it that came first.
      const waiting = edits.find((e) => e.id === message.id);
      if (waiting) {
        edits = edits.filter((e) => e !== waiting);
        const text = await openPendingEdit(db, waiting.id, waiting.sealed);
        // Both times are from their clock: only within the edit window.
        if ((text.trim() !== '' || message.media) && waiting.at - message.at <= EDIT_WINDOW_MS + EDIT_GRACE_MS) await setText(db, conv.id, message.id, text, waiting.at);
      }
      // A reaction to it that came first.
      const reacted = conv.reactions?.find((r) => r.tag === tag);
      if (reacted) {
        conv.reactions = conv.reactions!.filter((r) => r !== reacted);
        await setReaction(db, conv.id, message.id, 'theirs', await openPendingReaction(db, reacted.tag, reacted.sealed), reacted.at);
      }
    } else if (message.kind === 'seen') {
      // They opened these: our messages in this conversation only (noted
      // above). With `earlier`, the ones before too: ours written up to
      // the oldest of those named that's here, that second included (times
      // are whole seconds).
      let earlier = 0;
      if (message.earlier) {
        let oldest = Infinity;
        for (const id of new Set(message.seen)) {
          const m = await db.get('messages', [conv.id, id]);
          if (m?.out) oldest = Math.min(oldest, m.at);
        }
        if (oldest !== Infinity) earlier = await noteSeenBefore(db, conv.id, oldest);
      }
      changed = had.seen + earlier > 0;
    } else if (message.kind === 'edit' && message.edit) {
      // Only their own messages in this conversation, within a day of sending
      // (with an hour of grace for clocks and late arrivals), and the latest
      // edit wins (of two sent in the same second, the one taken in last).
      // One for a message that hasn't arrived yet is kept, sealed, until it
      // does; not for one deleted here, nor one sent before the conversation
      // was cleared (it would be dropped).
      const { to, text } = message.edit;
      const target = await getMessage(db, conv.id, to);
      if (target) {
        const inTime = message.at - sentAt(target) <= EDIT_WINDOW_MS + EDIT_GRACE_MS;
        if (!target.out && !target.sticker && inTime && (text.trim() !== '' || target.media)) {
          changed = await setText(db, conv.id, to, text, message.at);
          if (changed) touched = to;
        }
      } else if (!deleted(await tagOf(to)) && message.at > floor) {
        // Kept apart from the record, the newest that fit (capEdits): an
        // edit for a message that never comes costs little, and not for long
        // (tidied lets it go with the others). Of two sent in the same
        // second, the one taken in last.
        const kept = edits.filter((e) => !(e.id === to && e.at <= message.at));
        if (!kept.some((e) => e.id === to)) {
          kept.push({ id: to, at: message.at, sealed: await sealPendingEdit(db, to, text) });
          editCame = t;
        }
        edits = capEdits(kept);
      }
    } else if (message.kind === 'delete' && message.delete) {
      // Only their own messages: a delete can't reach ours. Each is
      // remembered as gone, here or still to come, so it's dropped if it
      // comes (again), until it no longer could: it was sent before this
      // delete, by their clock.
      for (const id of message.delete) {
        const target = await db.get('messages', [conv.id, id]);
        if (target?.out) continue;
        if (target) {
          if (target.status === 'received' && conv.unread > 0) conv.unread -= 1;
          await deleteMessage(db, conv.id, id);
          changed = true;
        }
        // Gone from their side too, so a delete of ours for both sides
        // mustn't name it: it names their newest message here instead.
        if (conv.lastMessage?.id === id) delete conv.lastMessage;
        ids.gone = remember(ids.gone, await tagOf(id), message.at, MAX_GONE).days;
      }
    } else if (message.kind === 'reaction' && message.reaction) {
      // To a message of this conversation only, by their clock: the latest
      // wins (of two sent in the same second, the one taken in last). One to
      // a message not here yet (one of theirs still on its way) is kept,
      // sealed, until it comes; not for one deleted here, nor one sent before
      // the conversation was cleared (it would be dropped).
      const { to, e } = message.reaction;
      const target = await getMessage(db, conv.id, to);
      if (target) {
        changed = await setReaction(db, conv.id, target.id, 'theirs', e, message.at);
      } else {
        const toTag = await tagOf(to);
        if (!deleted(toTag) && message.at > floor) {
          const kept = (conv.reactions ?? []).filter((r) => !(r.tag === toTag && r.at <= message.at));
          if (!kept.some((r) => r.tag === toTag)) kept.push({ tag: toTag, at: message.at, sealed: await sealPendingReaction(db, toTag, e) });
          conv.reactions = kept.slice(-MAX_PENDING_REACTIONS);
        }
      }
    }
    // `end` is reserved and does nothing (docs/protocol.md): no app sends
    // it. A conversation an older version ended on one is active again from
    // the next thing they send.
    if (message.kind !== 'end' && conv.status === 'ended') {
      conv.status = 'active';
      changed = true;
    }
    // A delete of the whole conversation takes, by their clock, their
    // messages sent by then, and ours up to the newest they had by then
    // (named by it as `last`, or by an earlier receipt, reaction or reply).
    // Never ours by our clock against theirs, which may differ. Something of
    // theirs from before it that comes later and names more of ours (a late
    // receipt) takes those too: they had them when they deleted. But never
    // one we wrote after taking the delete in (by our clock): their clock may
    // have been set back since, and then dates what they had of it before
    // their delete. Nor, if the delete's `last` named one of ours, any of
    // ours newer than that one: their app names the newest of ours it had,
    // so a newer one (on its way when they deleted) reached them after it,
    // and they keep it. Only their delete does this, not ours.
    const theirs = conv.theirClear;
    if (theirs && (clear || (had.here && message.at <= theirs.upTo))) {
      const { upTo, here, ours } = theirs;
      // Their delete itself (not a later receipt that takes more) forgets
      // where the user first wrote, as ours does: the chat starts over.
      const { left, unread, removed } = await clearMessages(
        db,
        conv.id,
        { theirs: upTo, oursHadBy: upTo, oursWrittenBy: Math.min(here, ours ?? Infinity) },
        { forgetAnswered: clear },
      );
      conv.unread = unread;
      // Out of the list until either side writes again. In neither list
      // then (not blocked): the name the user gave it goes too.
      if (left === 0) {
        conv.hidden = true;
        if (conv.status !== 'blocked') delete conv.custom;
      }
      // Edits and reactions waiting for messages it took (sent before them) go too.
      if (edits.some((e) => e.at <= upTo)) edits = edits.filter((e) => e.at > upTo);
      if (conv.reactions) conv.reactions = conv.reactions.filter((r) => r.at > upTo);
      if (clear || removed > 0) changed = true;
    }
    if (changed) conv = await withPreview(db, conv, touched);
    await saveConversation(db, conv, ids, before, { now: edits, before: editsBefore, ...(editCame !== undefined ? { at: editCame } : {}) });
    return changed;
  }

  /**
   * Whether an envelope written for one of a conversation's keys came through
   * that conversation's mailbox: ours for it; or one of ours it used until
   * recently (retire); or, in a chat someone started through our link, the
   * link's intro mailbox: they write there until they hear of ours, so it
   * counts until introUntil (receive). A chat from before the intro mailbox
   * was kept on it asks the link (upkeep then keeps it on the chat).
   */
  async function cameThrough(c: ConversationRecord, mailbox: string): Promise<boolean> {
    const t = now();
    if (c.myMailbox !== null && mailbox === c.myMailbox) return true;
    if ((c.formerMailboxes ?? []).some((f) => f.id === mailbox && (f.until === undefined || t < f.until))) return true;
    if (c.role !== 'owner' || (c.introUntil !== undefined && t >= c.introUntil)) return false;
    return mailbox === (c.intro ?? (await introOf(c.link.id)));
  }

  /**
   * Links whose intro mailbox the current sync asked for and didn't get:
   * gone, or not now (out of reach, refused, or a bundle that isn't the
   * link's). Each is asked once per sync.
   */
  let unresolved = new Map<string, 'gone' | 'later'>();

  /**
   * The intro mailbox of one of our links: the current one, or one replaced
   * while its keys are kept. A link made before it was kept learns it from
   * its bundle. If that can't be fetched now, this throws NotYet: only the
   * envelopes that need it wait for the next sync, the rest go on.
   */
  async function introOf(linkId: string): Promise<string | undefined> {
    const known = await introMailbox(db, linkId);
    if (known) return known;
    const link = (await listLinks(db)).find((l) => l.id === linkId);
    const asked = unresolved.get(linkId);
    if (!link || asked === 'gone') return undefined;
    if (asked === 'later') throw new NotYet();
    let bundle: Bundle;
    try {
      bundle = await ownBundle(link);
    } catch (err) {
      // Gone (revoked or replaced elsewhere): nothing comes through it now.
      const gone = err instanceof ApiError && err.code === 'not_found';
      unresolved.set(linkId, gone ? 'gone' : 'later');
      if (gone) return undefined;
      throw new NotYet();
    }
    await setLinkMailbox(db, linkId, bundle.mailbox);
    return bundle.mailbox;
  }

  /**
   * One of our links' bundle, checked to be that link's before anything in
   * it is kept: signed by our link signing key (the link's fingerprint), and
   * listing a key we made for this link. A server mixing up bundles must not
   * leave a link taking first messages through another's mailbox.
   */
  async function ownBundle(link: LinkRecord): Promise<Bundle> {
    const bundle = await signedBundle(link);
    const ours = bundle.keys.some((k) => link.keys.some((mine) => mine.from === k.from && (mine.pub === undefined || mine.pub === toBase64Url(k.key))));
    if (!ours) throw new BundleMismatch('not a key of this link');
    return bundle;
  }

  /** One of our links' bundle, signed by our link signing key (the link's fingerprint). */
  async function signedBundle(link: LinkRecord): Promise<Bundle> {
    const bundle = await api.request('GET', `/links/${link.id}`, {}, checkBundle);
    // Checked as of its newest key's start, so a link whose keys lapsed
    // while the app was away still checks.
    await verifyBundle(link, bundle, Math.max(...bundle.keys.map((k) => k.from)));
    return bundle;
  }

  /**
   * The user opened a conversation (every time it opens): no longer unread,
   * and opened, so an empty one stays once they delete it (forgetEmpty).
   */
  async function markRead(conv: string): Promise<void> {
    const c = await getConversation(db, conv);
    if (c && (c.unread > 0 || !c.opened)) await update(conv, (current) => (current.unread > 0 || !current.opened ? { ...current, unread: 0, opened: true } : null));
  }

  /**
   * What conversations remember to drop envelopes that come again (replay.ts)
   * goes once nothing it covers can still be taken in, also in conversations
   * nothing comes to any more (deleted ones, say). Needs no network.
   */
  async function forgetExpired(): Promise<void> {
    type Tidied = { c: ConversationRecord; ids: ConversationIds; edits: PendingEdit[] };
    const unchanged = (c: ConversationRecord, before: ConversationIds, edits: PendingEdit[], after: Tidied) =>
      after.c === c && after.edits === edits && ID_KINDS.every((kind) => after.ids[kind] === before[kind]);
    for (const c of await listConversations(db)) {
      const kept = await getIds(db, c.id);
      const edits = await getPendingEdits(db, c.id);
      if (unchanged(c, kept, edits, await tidied(c, now(), kept, edits))) continue;
      await withLock(`send:${c.id}`, async () => {
        const current = await getConversation(db, c.id);
        if (!current) return;
        const before = await getIds(db, c.id);
        const editsBefore = await getPendingEdits(db, c.id);
        const after = await tidied(current, now(), before, editsBefore);
        if (!unchanged(current, before, editsBefore, after)) await saveConversation(db, after.c, after.ids, before, { now: after.edits, before: editsBefore });
      });
    }
    await forgetEarly(db, now() - MAX_AGE);
  }

  /**
   * A conversation someone started through our link, out of the list with
   * no messages (its first one dropped, deleted or cleared before it came;
   * or cleared by their delete of the whole conversation; or, by older
   * versions, started by an edit, reaction or delete), that the user never
   * opened (ConversationRecord.opened, set by markRead; in one from before
   * that was kept, no key of ours either, which opening made) and we never
   * answered (no mailbox of ours). Not a blocked one. It's kept while
   * something more can come for it, and goes 31 days after the newest
   * envelope taken in (their clock), once nothing sent by then can still
   * arrive. One from before that was kept counts from the first upkeep that
   * finds it, plus a day for a clock ahead. Chats the user opened and
   * deleted on this device stay (their keys and mailbox too, so either side
   * can write again).
   */
  async function forgetEmpty(): Promise<void> {
    const empty = (c: ConversationRecord) =>
      c.role === 'owner' && c.hidden === true && c.status !== 'blocked' && !c.opened && c.myKey === null && unanswered(c);
    let legacy: number | undefined;
    const due = async (c: ConversationRecord) => {
      if (c.newest) return now() >= c.newest.at + MAX_AGE;
      if (legacy === undefined) {
        legacy = await getMeta<number>(db, META_EMPTY_SINCE);
        // Not set yet, or set by a clock that ran ahead (it was set back since): from now.
        if (typeof legacy !== 'number' || legacy > now()) {
          legacy = now();
          await putMeta(db, META_EMPTY_SINCE, legacy);
        }
      }
      return now() >= legacy + DAY + MAX_AGE;
    };
    for (const c of await listConversations(db)) {
      if (!empty(c) || !(await due(c))) continue;
      await withLock(`send:${c.id}`, async () => {
        const current = await getConversation(db, c.id);
        if (current && empty(current) && (await due(current))) await dropEmptyConversation(db, c.id);
      });
    }
  }

  /**
   * Deletes what a change that stopped halfway left on this device with
   * nothing to show it (store.ts): messages whose conversation isn't here,
   * with their files, and files whose message isn't. Each only once a later
   * upkeep, SWEEP_GRACE_MS or more after one first found it, finds it still
   * stray; at most SWEEP_MOST of each per upkeep, the rest at the next.
   * Conversations are looked through whole (one step each), files
   * SWEEP_SCAN at a time, going on where the last upkeep stopped. A
   * conversation's messages go only under its lock, which taking a message
   * in holds. And clocks kept with a time last sent whose time a version
   * before this one deleted (dropStrayClocks), at once: nothing writes one
   * without the other. One copy of the app at a time. Needs no network.
   */
  function sweep(): Promise<void> {
    return withLock('sweep', async () => {
      const t = now();
      const was = await getSweep(db);
      // A time ahead of now was set by a clock set back since: from now.
      const since = (seen: number | undefined) => (seen === undefined || seen > t ? t : seen);
      const due = (seen: number) => t - seen >= SWEEP_GRACE_MS;

      const first = new Map(was.convs.map((c) => [c.id, c.seen]));
      const convs: { id: string; seen: number }[] = [];
      let left = SWEEP_MOST;
      for (const id of (await strayConversations(db)).slice(0, SWEEP_KEPT)) {
        const c = { id, seen: since(first.get(id)) };
        if (left > 0 && due(c.seen)) {
          const most = left;
          const removed = await withLock(`send:${id}`, () => dropStrayMessages(db, id, most));
          left -= removed;
          // All of its messages went, or its conversation is here now: no longer noted.
          if (removed < most) continue;
        }
        convs.push(c);
      }

      const files = new Map(was.files.map((f) => [JSON.stringify(f.key), { key: f.key, seen: since(f.seen) }]));
      const { strays, last } = await strayFiles(db, was.after, SWEEP_SCAN);
      for (const key of strays) if (!files.has(JSON.stringify(key))) files.set(JSON.stringify(key), { key, seen: t });
      // Those due are looked at again as they're deleted: any whose message
      // came meanwhile stays, and isn't noted any more.
      const ready = [...files.values()].filter((f) => due(f.seen)).slice(0, SWEEP_MOST);
      await dropStrayFiles(db, ready.map((f) => f.key));
      for (const f of ready) files.delete(JSON.stringify(f.key));
      await putSweep(db, { convs, files: [...files.values()].slice(0, SWEEP_KEPT), ...(last ? { after: last } : {}) });
      await dropStrayClocks(db);
    });
  }

  /**
   * Upkeep, run at a random moment after the app opens: tops up the mailbox
   * pool and the token wallets (as refillSoon does once they run low), so a
   * send rarely has to fetch first; deletes old keys whose time has come
   * (telling other copies, onKeysDeleted); forgets what conversations
   * remember of envelopes too old to come again, and empty conversations
   * through our link nothing more can come for that we never opened;
   * deletes messages and files left with nothing to show them, and clocks
   * an older version left without their time (sweep);
   * settles a link change whose answer was lost; fills in what older
   * versions didn't keep (links' intro mailboxes and keys); gives the link
   * a new key when due; and, last, deletes uploads still to delete.
   */
  async function maintain(): Promise<void> {
    const steps = [
      forgetExpired,
      forgetEmpty,
      forgetNames,
      sweep,
      healMailboxes,
      topUpPool,
      topUp,
      topUpMedia,
      async () => {
        if ((await deleteExpiredKeys(db, now())) > 0) {
          findKey.clear();
          deps.onKeysDeleted?.();
        }
      },
      async () => {
        const changed = await settleLinkChange(db, session, api, Math.floor(now() / 1000));
        if (changed === 'new-key') deps.onNewLink?.();
        else if (changed) deps.onLinks?.();
      },
      backfillLinks,
      backfillIntros,
      async () => {
        if ((await rotateLinkKey(db, session, Math.floor(now() / 1000))) === 'new-link') deps.onNewLink?.();
      },
      // Last: a big list takes minutes (its requests are paced), and the
      // top-ups above shouldn't wait for it.
      flushUploadDeletes,
    ];
    // Each on its own: one that fails (out of reach, or a daily limit
    // reached) doesn't keep the others from running. The first failure is
    // reported once all have run. Once stopped (stop()), no more start: the
    // one under way is the last.
    let failure: { err: unknown } | null = null;
    for (const step of steps) {
      if (stopped) break;
      try {
        await step();
      } catch (err) {
        failure ??= { err };
      }
    }
    if (failure) throw failure.err;
  }

  /**
   * Mailboxes we hold that the server no longer has as ours: left from an
   * account replaced on this device (before a new setup wiped such data).
   * They leave the pool, and a conversation that gave one as our reply
   * address takes a new one with its next message or receipt, which tells
   * the other side. Blocked conversations are left alone (their mailbox was
   * discarded on purpose).
   */
  async function healMailboxes(): Promise<void> {
    // Once a day is plenty: this only finds data left from an old account.
    const checked = await getMeta<number>(db, META_MAILBOXES_CHECKED);
    if (typeof checked === 'number' && now() - checked >= 0 && now() - checked < DAY) return;
    const convs = (await listConversations(db)).filter((c) => c.status === 'active' && c.myMailbox !== null);
    const ids = [...new Set([...(await pooled(db)), ...convs.map((c) => c.myMailbox!)])];
    if (ids.length === 0) return;
    const missing = new Set<string>();
    for (let i = 0; i < ids.length; i += CHECK_CHUNK) {
      try {
        const out = await session.call('POST', '/mailboxes/check', { ids: ids.slice(i, i + CHECK_CHUNK) }, checkObject);
        if (Array.isArray(out.missing)) for (const m of out.missing) if (typeof m === 'string') missing.add(m);
      } catch {
        return;
      }
    }
    await putMeta(db, META_MAILBOXES_CHECKED, now());
    if (missing.size === 0) return;
    await dropFromPool(db, missing);
    for (const c of convs) {
      if (!missing.has(c.myMailbox!)) continue;
      await withLock(`send:${c.id}`, async () => {
        const current = await getConversation(db, c.id);
        if (current && current.myMailbox === c.myMailbox) await putConversation(db, { ...current, myMailbox: null, ...retire(current, current.myMailbox) });
      });
    }
  }

  /**
   * What older versions didn't keep, from the link's bundle: the intro
   * mailbox of a link made before it was kept; its keys, if made before keys
   * were indexed; and a key sealed but never indexed (an older version
   * published a new key, and the app closed before it indexed it). Each key
   * the bundle lists that isn't indexed is, if the key sealed here under its
   * name is its private half, so first messages to it can be opened. A
   * loose key it doesn't list and older than its newest can never be
   * offered again, and goes, so it isn't asked about again.
   */
  async function backfillLinks(): Promise<void> {
    for (const link of await listLinks(db)) {
      const loose = await looseLinkKeys(db, link.id);
      if (link.mailbox && loose.length === 0 && (await hasLinkKey(db, link.id))) continue;
      let bundle: Bundle;
      try {
        // The mailbox is taken only from a bundle listing a key we know is this link's.
        bundle = link.mailbox ? await signedBundle(link) : await ownBundle(link);
      } catch {
        continue;
      }
      const mailbox = link.mailbox ?? bundle.mailbox;
      for (const k of bundle.keys) {
        const name = keyName(link.id, k.from);
        if ((await hasKey(db, toBase64Url(k.key))) || !(await sealedMatches(db, name, k.key))) continue;
        await indexKey(db, k.key, { name, link: { id: link.id, fingerprint: link.fingerprint, mailbox } });
      }
      if (loose.length > 0) await dropLooseLinkKeys(db, link.id, loose, Math.max(...bundle.keys.map((k) => k.from)));
      if (!link.mailbox) await setLinkMailbox(db, link.id, bundle.mailbox);
    }
  }

  /**
   * Chats someone started through our link before the intro mailbox was
   * kept on each: it comes from the link (backfillLinks), and is kept on the
   * chat, which then needs neither the network nor the link, even once the
   * link is revoked or replaced.
   */
  async function backfillIntros(): Promise<void> {
    for (const c of await listConversations(db)) {
      if (c.role !== 'owner' || c.intro !== undefined) continue;
      const intro = await introMailbox(db, c.link.id);
      if (intro) await update(c.id, (current) => (current.intro === undefined ? { ...current, intro } : null));
    }
  }

  /** Drops the unsealed copies of our keys kept here: another copy of the app deleted some (onKeysDeleted). */
  function forgetKeys(): void {
    findKey.clear();
  }

  /**
   * Whether the last sync stopped partway through the inbox (its pages, or
   * its time, ran out), so the next carries on now. Not while fetching is
   * paused (rate_limited, daily_limit): the end of the pause carries on
   * (onResume).
   */
  function partway(): boolean {
    return walk !== null && !paused();
  }

  return { startConversation, send, sendMedia, resend, fetchMedia, discardUploads, flushUploadDeletes, deleteForEveryone, deleteHere, edit, sync, partway, stop, markRead, markSeen, react, block, unblock, rename, tidyName, remove, maintain, forgetKeys };
}

export type Messaging = ReturnType<typeof createMessaging>;
