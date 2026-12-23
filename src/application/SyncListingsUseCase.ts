import type { FlightSource, SearchCriteria } from '../domain/ports/FlightSource.js';
import type { ListingRepository, SyncPlan } from '../domain/ports/ListingRepository.js';
import type { Notifier } from '../domain/ports/Notifier.js';
import type { StoredListing } from '../domain/entities/StoredListing.js';
import type { ChangeKind } from '../domain/entities/ListingChange.js';
import type { Clock } from './Clock.js';
import type { CleanupSummary, MessageJanitor } from './MessageJanitor.js';
import { compactYmd, diffListings } from './ListingDiffer.js';

export interface NotifyPolicy {
  readonly NEW: boolean;
  readonly PRICE_DOWN: boolean;
  readonly PRICE_UP: boolean;
}

export interface SyncSummary {
  readonly fetched: number;
  readonly notified: number;
  readonly counts: Record<ChangeKind, number>;
  readonly cleanup: CleanupSummary;
}

export interface Logger {
  info(message: string): void;
  error(message: string, error?: unknown): void;
}

export class SyncListingsUseCase {
  constructor(
    private readonly source: FlightSource,
    private readonly repository: ListingRepository,
    private readonly notifier: Notifier,
    private readonly janitor: MessageJanitor,
    private readonly clock: Clock,
    private readonly policy: NotifyPolicy,
    private readonly logger: Logger,
    private readonly dryRun: boolean,
  ) {}

  async execute(criteria: SearchCriteria): Promise<SyncSummary> {
    const current = await this.source.fetchCurrent(criteria);
    const active = this.repository.loadActive();
    const { changes, plan } = diffListings(current, active, {
      from: compactYmd(criteria.depDateFrom),
      to: compactYmd(criteria.depDateTo),
    });

    const counts: Record<ChangeKind, number> = {
      NEW: 0,
      PRICE_DOWN: 0,
      PRICE_UP: 0,
      SOLD_OUT: 0,
    };
    const failedNew = new Set<string>();
    const failedUpdate = new Set<string>();
    let notified = 0;

    for (const change of changes) {
      counts[change.kind] += 1;
      if (change.kind === 'SOLD_OUT') continue;
      if (!this.policy[change.kind]) continue;
      try {
        await this.notifier.notify(change);
        notified += 1;
      } catch (error) {
        if (change.kind === 'NEW') {
          failedNew.add(change.listing.fareKey);
        } else {
          failedUpdate.add(change.listing.fareKey);
        }
        this.logger.error(`발송 실패 (${change.kind} ${change.listing.fareKey})`, error);
      }
    }

    const effectivePlan: SyncPlan = {
      insert: plan.insert.filter((listing) => !failedNew.has(listing.fareKey)),
      updatePrice: plan.updatePrice.filter((listing) => !failedUpdate.has(listing.fareKey)),
      touch: [
        ...plan.touch,
        ...plan.updatePrice.filter((listing) => failedUpdate.has(listing.fareKey)),
      ],
      close: plan.close,
    };

    let activeFareKeys: ReadonlySet<string>;
    if (this.dryRun) {
      this.logger.info('DRY_RUN=true: DB 저장을 건너뜁니다.');
      activeFareKeys = expectedActiveKeys(active, effectivePlan);
    } else {
      this.repository.applySync(effectivePlan, this.clock.nowIso());
      activeFareKeys = new Set(this.repository.loadActive().map((s) => s.fareKey));
    }

    const cleanup = await this.janitor.sweep(activeFareKeys);

    return { fetched: current.length, notified, counts, cleanup };
  }
}

function expectedActiveKeys(
  active: readonly StoredListing[],
  plan: SyncPlan,
): ReadonlySet<string> {
  const closed = new Set(plan.close.map((s) => s.fareKey));
  const keys = new Set<string>();
  for (const stored of active) {
    if (!closed.has(stored.fareKey)) keys.add(stored.fareKey);
  }
  for (const listing of plan.insert) {
    keys.add(listing.fareKey);
  }
  return keys;
}
