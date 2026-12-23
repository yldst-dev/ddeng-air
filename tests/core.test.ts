import test from 'node:test';
import assert from 'node:assert/strict';
import type { Listing } from '../src/domain/entities/Listing.js';
import type { ListingChange } from '../src/domain/entities/ListingChange.js';
import type { FlightSource, SearchCriteria } from '../src/domain/ports/FlightSource.js';
import type { Notifier } from '../src/domain/ports/Notifier.js';
import type {
  MessageCloseResult,
  MessageDeleter,
  MessageDeleteResult,
} from '../src/domain/ports/MessageDeleter.js';
import type { Clock } from '../src/application/Clock.js';
import { diffListings } from '../src/application/ListingDiffer.js';
import { MessageJanitor } from '../src/application/MessageJanitor.js';
import { SyncListingsUseCase, type Logger } from '../src/application/SyncListingsUseCase.js';
import { SqliteListingRepository } from '../src/infrastructure/persistence/SqliteListingRepository.js';
import { TelegramNotifier } from '../src/infrastructure/telegram/TelegramNotifier.js';
import { formatChange } from '../src/infrastructure/telegram/messageFormatter.js';
import {
  dedupeCheapest,
  parseEnvelope,
  toListing,
} from '../src/infrastructure/source/TtangFlightSource.js';
import {
  SystemClock,
  formatYmd,
  limitDepartureWindow,
} from '../src/infrastructure/time/SystemClock.js';
import { loadConfig } from '../src/infrastructure/config/AppConfig.js';

const silentLogger: Logger = {
  info(): void {},
  error(): void {},
};

function sampleListing(overrides: Partial<Listing> = {}): Listing {
  return {
    fareKey: 'RT|L|7C|ICN|NRT|20260808|20260811',
    trip: 'RT',
    gubun: 'L',
    airline: '제주항공',
    airlineCode: '7C',
    depCode: 'ICN',
    depName: '인천',
    arrCode: 'NRT',
    arrName: '도쿄/나리타',
    depDate: '20260808',
    arrDate: '20260811',
    tripDay: '3박4일',
    minimumCnt: 1,
    price: 199000,
    payload: '{}',
    ...overrides,
  };
}

const criteria: SearchCriteria = {
  trip: 'RT',
  gubun: 'L',
  depDateFrom: '2026-08-07',
  depDateTo: '2026-08-10',
  adt: 1,
};

const fixedClock: Clock = {
  nowIso: () => '2026-08-06T00:00:00.000Z',
  today: () => new Date(Date.UTC(2026, 7, 6)),
  todayYmd: () => '2026-08-06',
};

test('SyncListingsUseCase retries failed NEW and PRICE_DOWN notifications on next cycle', async () => {
  const repo = new SqliteListingRepository(':memory:');
  try {
    let listings = [sampleListing({ price: 200000, minimumCnt: 2 })];
    let shouldFail = true;
    const delivered: ListingChange[] = [];

    const source: FlightSource = {
      async fetchCurrent() {
        return listings;
      },
    };
    const notifier: Notifier = {
      async notify(change) {
        if (shouldFail) throw new Error('temporary telegram outage');
        delivered.push(change);
        repo.save(change.listing.fareKey, '-1001', 101);
      },
    };
    const deleter: MessageDeleter = {
      async deleteMessage(): Promise<MessageDeleteResult> {
        return { status: 'deleted' };
      },
      async markClosed(): Promise<MessageCloseResult> {
        return { status: 'edited' };
      },
    };
    const janitor = new MessageJanitor(repo, repo, deleter, silentLogger, 5, false);
    const useCase = new SyncListingsUseCase(
      source,
      repo,
      notifier,
      janitor,
      fixedClock,
      { NEW: true, PRICE_DOWN: true, PRICE_UP: true },
      silentLogger,
      false,
    );

    const first = await useCase.execute(criteria);
    assert.equal(first.counts.NEW, 1);
    assert.equal(first.notified, 0);
    assert.equal(repo.loadActive().length, 0);

    shouldFail = false;
    const second = await useCase.execute(criteria);
    assert.equal(second.counts.NEW, 1);
    assert.equal(second.notified, 1);
    assert.equal(repo.loadActive().length, 1);
    assert.equal(repo.loadActive()[0]?.minimumCnt, 2);

    listings = [sampleListing({ price: 150000, minimumCnt: 1, tripDay: '2박3일' })];
    shouldFail = true;
    const third = await useCase.execute(criteria);
    assert.equal(third.counts.PRICE_DOWN, 1);
    assert.equal(third.notified, 0);
    assert.equal(repo.loadActive()[0]?.lastSentPrice, 200000);
    assert.equal(repo.findAll().length, 1);

    shouldFail = false;
    const fourth = await useCase.execute(criteria);
    assert.equal(fourth.counts.PRICE_DOWN, 1);
    assert.equal(fourth.notified, 1);
    assert.equal(repo.loadActive()[0]?.lastSentPrice, 150000);
    assert.equal(repo.loadActive()[0]?.minimumCnt, 1);
    assert.equal(repo.loadActive()[0]?.tripDay, '2박3일');
    assert.equal(delivered.length, 2);
  } finally {
    repo.close();
  }
});

test('TelegramNotifier redacts token, respects allowlist, handles 429 and edit semantics', async () => {
  const repo = new SqliteListingRepository(':memory:');
  const originalFetch = globalThis.fetch;
  const token = '999999:SECRET_TOKEN_VALUE';

  try {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    let attempt = 0;

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      calls.push({ url, body });
      attempt += 1;

      if (url.endsWith('/sendMessage') && attempt === 1) {
        return new Response(
          JSON.stringify({ ok: false, description: 'Too Many Requests', parameters: { retry_after: 1 } }),
          { status: 429 },
        );
      }
      if (url.endsWith('/sendMessage')) {
        return new Response(JSON.stringify({ ok: true, result: { message_id: 55 } }), {
          status: 200,
        });
      }
      if (url.endsWith('/editMessageText') && body.message_id === 55) {
        return new Response(
          JSON.stringify({ ok: false, description: 'Bad Request: message is not modified' }),
          { status: 400 },
        );
      }
      if (url.endsWith('/editMessageText') && body.message_id === 66) {
        return new Response(JSON.stringify({ ok: false, description: 'Internal error' }), {
          status: 500,
        });
      }
      if (url.endsWith('/deleteMessage') && body.message_id === 77) {
        throw new Error(`network failure at https://api.telegram.org/bot${token}/deleteMessage`);
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const notifier = new TelegramNotifier(
      {
        botToken: token,
        allowedChatIds: ['-1001'],
        sendIntervalMs: 0,
        dryRun: false,
        loudMaxPrice: 250000,
      },
      repo,
      silentLogger,
    );

    const listing = sampleListing();
    await notifier.notify({ kind: 'NEW', listing });
    assert.equal(repo.findByFareKey(listing.fareKey)[0]?.messageId, 55);

    const callsBeforeNotModified = calls.length;
    await notifier.notify({ kind: 'PRICE_DOWN', listing, previousPrice: 220000 });
    assert.equal(calls.length, callsBeforeNotModified + 1);
    assert.equal(repo.findByFareKey(listing.fareKey)[0]?.messageId, 55);

    repo.save(listing.fareKey, '-1001', 66);
    const callsBeforeTransientEdit = calls.length;
    await assert.rejects(() =>
      notifier.notify({ kind: 'PRICE_DOWN', listing, previousPrice: 220000 }),
    );
    assert.equal(calls.length, callsBeforeTransientEdit + 1);
    assert.equal(repo.findByFareKey(listing.fareKey)[0]?.messageId, 66);

    const callsBeforeUnauthorized = calls.length;
    const skipped = await notifier.deleteMessage('-9999', 12);
    assert.equal(skipped.status, 'skipped');
    assert.equal(calls.length, callsBeforeUnauthorized);

    const failedDelete = await notifier.deleteMessage('-1001', 77);
    assert.equal(failedDelete.status, 'failed');
    assert.ok(failedDelete.detail && !failedDelete.detail.includes(token));
    assert.ok(failedDelete.detail.includes('[REDACTED]'));
  } finally {
    globalThis.fetch = originalFetch;
    repo.close();
  }
});

test('TtangFlightSource parses OW listings, validates fields, and breaks ties by minimumCnt', () => {
  const xml =
    '<result><![CDATA[{"code":"OK","response":[{"tktCar":"7C","tktCarDesc":"제주항공","depCityCode":"ICN","depCityDesc":"인천","arrCityCode":"KIX","arrCityDesc":"오사카","departureDate":"20260808","arrivalDate":"","tripDay":"","minimumCnt":"2","totalPrice":"150000"},{"tktCar":"7C","tktCarDesc":"제주항공","depCityCode":"ICN","depCityDesc":"인천","arrCityCode":"KIX","arrCityDesc":"오사카","departureDate":"20260808","arrivalDate":"","tripDay":"","minimumCnt":1,"totalPrice":150000},{"tktCar":"7C","totalPrice":0}]}]]></result>';
  const envelope = parseEnvelope(xml);
  const owCriteria: SearchCriteria = { ...criteria, trip: 'OW' };
  const parsed = envelope.response
    .map((item) => toListing(item, owCriteria))
    .filter((item): item is Listing => item !== null);
  assert.equal(parsed.length, 2);

  const deduped = dedupeCheapest(parsed);
  assert.equal(deduped.length, 1);
  assert.equal(deduped[0]?.minimumCnt, 1);
  assert.equal(deduped[0]?.arrDate, '');

  assert.throws(() => parseEnvelope('<result><![CDATA[null]]></result>'));
});

test('messageFormatter handles OW layout and escapes malformed dates', () => {
  const ow = sampleListing({
    trip: 'OW',
    arrDate: '',
    tripDay: '',
    depDate: '<b>12345',
  });
  const formatted = formatChange({ kind: 'NEW', listing: ow });
  assert.ok(!formatted.text.includes('귀국'));
  assert.ok(!formatted.text.includes('편도 ·'));
  assert.ok(formatted.text.includes('&lt;b&gt;12345'));
  assert.ok(formatted.bookingUrl.includes('depdate0=%3Cb%3E12345'));
});

test('SystemClock computes Asia/Seoul calendar day independent of UTC date', () => {
  const clock = new SystemClock('Asia/Seoul');
  const kstFriday = clock.calendarDate(new Date('2026-08-06T15:30:00.000Z'));
  assert.equal(formatYmd(kstFriday), '2026-08-07');
  const window = limitDepartureWindow(kstFriday);
  assert.equal(formatYmd(window.from), '2026-08-11');
  assert.equal(formatYmd(window.to), '2026-08-13');
});

test('AppConfig rejects invalid env values and deduplicates chat IDs', () => {
  const snapshot = { ...process.env };
  try {
    process.env.TELEGRAM_BOT_TOKEN = 'test-token';
    process.env.TELEGRAM_ALLOWED_CHAT_IDS = '-1001, -1001, 12345';
    process.env.DRY_RUN = 'true';
    process.env.TTANG_TRIP = 'ow';
    process.env.TTANG_GUBUN = 'd';
    process.env.TZ = 'Asia/Seoul';
    process.env.MESSAGE_DELETE_MAX_ATTEMPTS = '5';
    process.env.SEND_INTERVAL_MS = '1200';
    process.env.LOUD_MAX_PRICE = '250000';
    process.env.TTANG_ADT = '1';

    const cfg = loadConfig();
    assert.deepEqual(cfg.telegram.allowedChatIds, ['-1001', '12345']);
    assert.equal(cfg.search.trip, 'OW');
    assert.equal(cfg.search.gubun, 'D');

    process.env.DRY_RUN = 'yes';
    assert.throws(() => loadConfig(), /true 또는 false/);
    process.env.DRY_RUN = 'true';

    process.env.MESSAGE_DELETE_MAX_ATTEMPTS = '0';
    assert.throws(() => loadConfig(), /1 이상/);
    process.env.MESSAGE_DELETE_MAX_ATTEMPTS = '5';

    process.env.SEND_INTERVAL_MS = '12abc';
    assert.throws(() => loadConfig(), /정수/);
    process.env.SEND_INTERVAL_MS = '1200';

    process.env.TZ = 'Invalid/Timezone';
    assert.throws(() => loadConfig(), /타임존/);
  } finally {
    for (const key of Object.keys(process.env)) {
      if (!(key in snapshot)) {
        delete process.env[key];
      }
    }
    Object.assign(process.env, snapshot);
  }
});

test('diffListings closes same-day and pre-window departures while keeping post-window active', () => {
  const mkStored = (depDate: string, arrDate: string) => ({
    ...sampleListing({
      fareKey: `RT|L|7C|ICN|NRT|${depDate}|${arrDate}`,
      depDate,
      arrDate,
    }),
    status: 'active' as const,
    lastSentPrice: 199000,
    firstSeen: '2026-08-06T00:00:00.000Z',
    lastSeen: '2026-08-06T00:00:00.000Z',
  });

  const active = [
    mkStored('20260807', '20260810'),
    mkStored('20260809', '20260812'),
    mkStored('20260812', '20260815'),
    mkStored('20260815', '20260818'),
  ];

  const { plan } = diffListings([], active, {
    from: '20260811',
    to: '20260813',
  });

  assert.deepEqual(
    plan.close.map((s) => s.depDate),
    ['20260807', '20260809', '20260812'],
  );
});

test('MessageJanitor falls back to markClosed on 48h undeletable messages and recovers abandoned rows', async () => {
  const repo = new SqliteListingRepository(':memory:');
  const originalFetch = globalThis.fetch;

  try {
    const listing = sampleListing({ depDate: '20260808', arrDate: '20260811', price: 189000 });
    const recoveredListing = sampleListing({
      fareKey: 'RT|L|TW|ICN|KIX|20260807|20260810',
      airline: '티웨이항공',
      airlineCode: 'TW',
      arrCode: 'KIX',
      arrName: '오사카',
      depDate: '20260807',
      arrDate: '20260810',
      price: 175000,
    });
    const kickedKey = 'RT|L|LJ|ICN|FUK|20260807|20260810';

    repo.applySync(
      { insert: [listing, recoveredListing], updatePrice: [], touch: [], close: [] },
      '2026-08-05T00:00:00.000Z',
    );
    repo.applySync(
      {
        insert: [],
        updatePrice: [],
        touch: [],
        close: repo.loadActive(),
      },
      '2026-08-08T00:00:00.000Z',
    );

    repo.save(listing.fareKey, '-1001', 201);
    repo.save(recoveredListing.fareKey, '-1001', 202);
    for (let i = 0; i < 5; i += 1) {
      repo.recordDeleteFailure(
        recoveredListing.fareKey,
        '-1001',
        'HTTP 400 {"ok":false,"description":"Bad Request: message can\'t be deleted for everyone"}',
      );
    }
    repo.save(kickedKey, '-1001', 203);
    for (let i = 0; i < 5; i += 1) {
      repo.recordDeleteFailure(kickedKey, '-1001', 'HTTP 403 Forbidden: bot was kicked');
    }

    const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = url.slice(url.lastIndexOf('/') + 1);
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      calls.push({ method, body });

      if (method === 'deleteMessage' && body.message_id === 201) {
        return new Response(
          JSON.stringify({
            ok: false,
            error_code: 400,
            description: "Bad Request: message can't be deleted for everyone",
          }),
          { status: 400 },
        );
      }
      if (method === 'editMessageText') {
        return new Response(JSON.stringify({ ok: true, result: { message_id: body.message_id } }), {
          status: 200,
        });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const notifier = new TelegramNotifier(
      {
        botToken: 'test-token',
        allowedChatIds: ['-1001'],
        sendIntervalMs: 0,
        dryRun: false,
        loudMaxPrice: 250000,
      },
      repo,
      silentLogger,
    );
    const janitor = new MessageJanitor(repo, repo, notifier, silentLogger, 5, false);

    const summary = await janitor.sweep(new Set());
    assert.equal(summary.deleted, 0);
    assert.equal(summary.markedClosed, 2);
    assert.equal(summary.retryScheduled, 0);
    assert.equal(summary.abandoned, 1);

    assert.deepEqual(
      repo.findAll().map((m) => m.fareKey),
      [kickedKey],
    );

    const deleteCalls = calls.filter((c) => c.method === 'deleteMessage');
    assert.deepEqual(
      deleteCalls.map((c) => c.body.message_id),
      [201],
    );

    const editCalls = calls.filter((c) => c.method === 'editMessageText');
    assert.equal(editCalls.length, 2);
    for (const call of editCalls) {
      assert.equal('reply_markup' in call.body, false);
      assert.ok(String(call.body.text).includes('<b>[마감]</b>'));
      assert.ok(String(call.body.text).includes('판매가 마감되었습니다.'));
    }
  } finally {
    globalThis.fetch = originalFetch;
    repo.close();
  }
});

test('TelegramNotifier marks stale undeletable message closed before sending refreshed NEW alert', async () => {
  const repo = new SqliteListingRepository(':memory:');
  const originalFetch = globalThis.fetch;

  try {
    const listing = sampleListing();
    repo.save(listing.fareKey, '-1001', 301);

    const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = url.slice(url.lastIndexOf('/') + 1);
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      calls.push({ method, body });

      if (method === 'deleteMessage') {
        return new Response(
          JSON.stringify({ ok: false, description: "Bad Request: message can't be deleted" }),
          { status: 400 },
        );
      }
      if (method === 'editMessageText') {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (method === 'sendMessage') {
        return new Response(JSON.stringify({ ok: true, result: { message_id: 302 } }), {
          status: 200,
        });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const notifier = new TelegramNotifier(
      {
        botToken: 'test-token',
        allowedChatIds: ['-1001'],
        sendIntervalMs: 0,
        dryRun: false,
        loudMaxPrice: 250000,
      },
      repo,
      silentLogger,
    );

    await notifier.notify({ kind: 'NEW', listing });

    assert.deepEqual(
      calls.map((c) => c.method),
      ['deleteMessage', 'editMessageText', 'sendMessage'],
    );
    assert.equal('reply_markup' in (calls[1]?.body ?? {}), false);
    assert.equal(repo.findByFareKey(listing.fareKey)[0]?.messageId, 302);
  } finally {
    globalThis.fetch = originalFetch;
    repo.close();
  }
});
