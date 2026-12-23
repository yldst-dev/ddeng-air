import type { FlightSource, SearchCriteria } from '../../domain/ports/FlightSource.js';
import { type Listing, buildFareKey } from '../../domain/entities/Listing.js';

const ENDPOINT = 'https://mm.ttang.com/ttangair/search/discount/listAct.do';
const REQUEST_TIMEOUT_MS = 30_000;
const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36';

interface RawFare {
  readonly tktCar?: unknown;
  readonly tktCarDesc?: unknown;
  readonly depCityCode?: unknown;
  readonly depCityDesc?: unknown;
  readonly arrCityCode?: unknown;
  readonly arrCityDesc?: unknown;
  readonly departureDate?: unknown;
  readonly arrivalDate?: unknown;
  readonly tripDay?: unknown;
  readonly minimumCnt?: unknown;
  readonly totalPrice?: unknown;
}

interface RawEnvelope {
  readonly code: string;
  readonly desc?: unknown;
  readonly response: readonly unknown[];
}

export class TtangFlightSource implements FlightSource {
  async fetchCurrent(criteria: SearchCriteria): Promise<Listing[]> {
    const body = new URLSearchParams({
      trip: criteria.trip,
      dep0: '',
      arr0: '',
      dep1: '',
      arr1: '',
      dep2: '',
      arr2: '',
      depdate0: criteria.depDateFrom,
      depdate1: criteria.depDateTo,
      depdate2: '',
      adt: String(criteria.adt),
      chd: '0',
      inf: '0',
      comp: '',
      car: '',
      groupId: '',
      pflAffId: '',
      pflAfsId: '',
      gubun: criteria.gubun,
      seq: '',
      requestData: '',
      page: '1',
      scale: '500',
      totalCnt: '0',
    });

    const refererParams = new URLSearchParams({
      trip: criteria.trip,
      gubun: criteria.gubun,
      depdate0: criteria.depDateFrom,
      depdate1: criteria.depDateTo,
    });
    const referer = `https://mm.ttang.com/ttangair/search/discount/limit.do?${refererParams.toString()}`;

    const res = await fetch(ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'X-Requested-With': 'XMLHttpRequest',
        Referer: referer,
        'User-Agent': USER_AGENT,
      },
      body: body.toString(),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    if (!res.ok) {
      throw new Error(`땡처리 API 응답 오류: HTTP ${res.status}`);
    }

    const text = await res.text();
    const envelope = parseEnvelope(text);

    const listings: Listing[] = [];
    for (const raw of envelope.response) {
      const listing = toListing(raw, criteria);
      if (listing !== null) {
        listings.push(listing);
      }
    }
    return dedupeCheapest(listings);
  }
}

export function dedupeCheapest(listings: readonly Listing[]): Listing[] {
  const byKey = new Map<string, Listing>();
  for (const listing of listings) {
    const existing = byKey.get(listing.fareKey);
    if (
      !existing ||
      listing.price < existing.price ||
      (listing.price === existing.price && listing.minimumCnt < existing.minimumCnt)
    ) {
      byKey.set(listing.fareKey, listing);
    }
  }
  return [...byKey.values()];
}

export function parseEnvelope(xml: string): RawEnvelope {
  const match = /<!\[CDATA\[([\s\S]*?)\]\]>/.exec(xml);
  if (!match || match[1] === undefined) {
    throw new Error('땡처리 API 응답에서 데이터(CDATA)를 찾지 못했습니다.');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(match[1]);
  } catch {
    throw new Error('땡처리 API 응답 JSON 파싱에 실패했습니다.');
  }

  if (parsed === null || typeof parsed !== 'object') {
    throw new Error('땡처리 API 응답 형식이 올바르지 않습니다.');
  }

  const envelope = parsed as Partial<RawEnvelope>;
  if (envelope.code !== 'OK' || !Array.isArray(envelope.response)) {
    throw new Error(`땡처리 API 비정상 응답: code=${String(envelope.code)}`);
  }

  return envelope as RawEnvelope;
}

export function toListing(raw: unknown, criteria: SearchCriteria): Listing | null {
  if (raw === null || typeof raw !== 'object') return null;
  const item = raw as RawFare;

  const airlineCode = readString(item.tktCar);
  const depCode = readString(item.depCityCode);
  const arrCode = readString(item.arrCityCode);
  const depDate = readString(item.departureDate);
  const price = Number(item.totalPrice);

  if (!airlineCode || !depCode || !arrCode || !depDate || !Number.isFinite(price) || price <= 0) {
    return null;
  }

  const arrDate = readString(item.arrivalDate);
  const tripDay = readString(item.tripDay);
  const rawMin = Number(item.minimumCnt);
  const minimumCnt = Number.isFinite(rawMin) && rawMin >= 1 ? Math.trunc(rawMin) : 1;

  return {
    fareKey: buildFareKey({
      trip: criteria.trip,
      gubun: criteria.gubun,
      airlineCode,
      depCode,
      arrCode,
      depDate,
      arrDate,
    }),
    trip: criteria.trip,
    gubun: criteria.gubun,
    airline: readString(item.tktCarDesc) || airlineCode,
    airlineCode,
    depCode,
    depName: readString(item.depCityDesc) || depCode,
    arrCode,
    arrName: readString(item.arrCityDesc) || arrCode,
    depDate,
    arrDate,
    tripDay,
    minimumCnt,
    price: Math.round(price),
    payload: JSON.stringify(raw),
  };
}

function readString(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}
