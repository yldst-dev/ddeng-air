import type { SearchCriteria } from '../domain/ports/FlightSource.js';
import { SyncListingsUseCase } from '../application/SyncListingsUseCase.js';
import { MessageJanitor } from '../application/MessageJanitor.js';
import { loadConfig, type AppConfig } from '../infrastructure/config/AppConfig.js';
import { TtangFlightSource } from '../infrastructure/source/TtangFlightSource.js';
import { SqliteListingRepository } from '../infrastructure/persistence/SqliteListingRepository.js';
import { TelegramNotifier } from '../infrastructure/telegram/TelegramNotifier.js';
import { ConsoleLogger } from '../infrastructure/logging/ConsoleLogger.js';
import { SystemClock, formatYmd, limitDepartureWindow } from '../infrastructure/time/SystemClock.js';

export interface Container {
  readonly config: AppConfig;
  readonly useCase: SyncListingsUseCase;
  readonly repository: SqliteListingRepository;
  buildCriteria(): SearchCriteria;
}

export function createContainer(): Container {
  const config = loadConfig();
  const logger = new ConsoleLogger();
  const clock = new SystemClock(config.timezone);

  const source = new TtangFlightSource();
  const repository = new SqliteListingRepository(config.databasePath);
  const notifier = new TelegramNotifier(config.telegram, repository, logger);
  const janitor = new MessageJanitor(
    repository,
    repository,
    notifier,
    logger,
    config.messageDeleteMaxAttempts,
    config.telegram.dryRun,
  );

  const useCase = new SyncListingsUseCase(
    source,
    repository,
    notifier,
    janitor,
    clock,
    config.policy,
    logger,
    config.telegram.dryRun,
  );

  return {
    config,
    useCase,
    repository,
    buildCriteria(): SearchCriteria {
      const { from, to } = limitDepartureWindow(clock.today());
      return {
        trip: config.search.trip,
        gubun: config.search.gubun,
        depDateFrom: formatYmd(from),
        depDateTo: formatYmd(to),
        adt: config.search.adt,
      };
    },
  };
}
