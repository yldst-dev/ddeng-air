import cron, { type ScheduledTask } from 'node-cron';
import { createContainer, type Container } from './container.js';
import { loadConfig } from '../infrastructure/config/AppConfig.js';
import { ConsoleLogger } from '../infrastructure/logging/ConsoleLogger.js';

let inFlight: Promise<void> | null = null;
let shuttingDown = false;

async function runCycle(logger: ConsoleLogger): Promise<void> {
  let container: Container | undefined;
  try {
    container = createContainer();
    const criteria = container.buildCriteria();
    logger.info(
      `수집 시작: ${criteria.trip}/${criteria.gubun} ${criteria.depDateFrom}~${criteria.depDateTo}`,
    );
    const summary = await container.useCase.execute(criteria);
    logger.info(
      `완료: 수집 ${summary.fetched}건 / 발송 ${summary.notified}건 ` +
        `(신규 ${summary.counts.NEW}, 하락 ${summary.counts.PRICE_DOWN}, ` +
        `상승 ${summary.counts.PRICE_UP}, 마감 ${summary.counts.SOLD_OUT}) ` +
        `/ 메시지 정리 삭제 ${summary.cleanup.deleted}건, 마감 전환 ${summary.cleanup.markedClosed}건 ` +
        `(재시도 대기 ${summary.cleanup.retryScheduled}, 보류 ${summary.cleanup.abandoned})`,
    );
  } catch (error) {
    logger.error('수집 주기 실행 실패', error);
  } finally {
    container?.repository.close();
  }
}

function triggerCycle(logger: ConsoleLogger): Promise<void> {
  if (shuttingDown) {
    return Promise.resolve();
  }
  if (inFlight !== null) {
    logger.info('이전 수집 주기가 아직 실행 중이어서 이번 회차를 건너뜁니다.');
    return inFlight;
  }
  const run = runCycle(logger).finally(() => {
    if (inFlight === run) {
      inFlight = null;
    }
  });
  inFlight = run;
  return run;
}

async function main(): Promise<void> {
  const logger = new ConsoleLogger();
  const config = loadConfig();

  if (!cron.validate(config.cronSchedule)) {
    throw new Error(`잘못된 CRON_SCHEDULE: ${config.cronSchedule}`);
  }

  let task: ScheduledTask | undefined;
  const detachSignals = (): void => {
    process.off('SIGTERM', shutdown);
    process.off('SIGINT', shutdown);
  };
  const shutdown = (signal: NodeJS.Signals): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(`${signal} 수신: 스케줄러를 종료합니다.`);
    task?.stop();
    if (inFlight !== null) {
      logger.info('실행 중인 수집 주기가 끝날 때까지 대기합니다.');
      void inFlight.finally(() => {
        detachSignals();
        logger.info('종료 완료.');
      });
    } else {
      detachSignals();
    }
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  if (config.runOnStart) {
    logger.info('RUN_ON_START=true: 시작 즉시 1회 실행합니다.');
    await triggerCycle(logger);
    if (shuttingDown) return;
  }

  task = cron.schedule(config.cronSchedule, () => void triggerCycle(logger), {
    timezone: config.timezone,
  });
  logger.info(
    `스케줄러 시작: "${config.cronSchedule}" (${config.timezone}). 다음 주기를 대기합니다.`,
  );
}

main().catch((error) => {
  const logger = new ConsoleLogger();
  logger.error('스케줄러 시작 실패', error);
  process.exitCode = 1;
});
