import { createRouteService, type RoutePort, type RouteService } from "./route-service-factory.js";
import type { CronAutomationService } from "./gateway/cron-automation-service.js";

export const cronRouteMethods = [
  "createCronJob",
  "deleteCronJob",
  "dismissCronReviewQueueItem",
  "findCronRunById",
  "getCronJob",
  "getCronRunDiff",
  "listCronJobs",
  "listCronReviewQueue",
  "retryCronReviewQueueItem",
  "runCronJobNow",
  "setCronJobEnabled",
  "updateCronJob",
] as const;

export type CronRouteMethod = (typeof cronRouteMethods)[number];
export type CronRoutePort = RoutePort<CronRouteMethod>;
export type CronRouteService = RouteService<CronRouteMethod>;

export function createCronRoutePort(cronAutomationService: CronAutomationService): CronRoutePort {
  const { reviews } = cronAutomationService;
  return {
    createCronJob: (input, creatorAuthority) => cronAutomationService.createCronJob(input, creatorAuthority),
    deleteCronJob: (jobId, expectedRevision) => cronAutomationService.deleteCronJob(jobId, expectedRevision),
    dismissCronReviewQueueItem: (itemId, actorId) => reviews.dismiss(itemId, actorId),
    findCronRunById: (runId) => cronAutomationService.findCronRunById(runId),
    getCronJob: (jobId) => cronAutomationService.getCronJobView(jobId),
    getCronRunDiff: (runId) => reviews.getRunDiff(runId),
    listCronJobs: (citadel) => cronAutomationService.listCronJobs(citadel),
    listCronReviewQueue: (limit) => reviews.list(limit),
    retryCronReviewQueueItem: (itemId, actorId) => reviews.retry(itemId, actorId),
    runCronJobNow: (jobId) => cronAutomationService.runCronJobNow(jobId),
    setCronJobEnabled: (jobId, enabled, expectedRevision) =>
      cronAutomationService.setCronJobEnabled(jobId, enabled, expectedRevision),
    updateCronJob: (jobId, input, expectedRevision, creatorAuthority) =>
      cronAutomationService.updateCronJob(jobId, input, expectedRevision, creatorAuthority),
  };
}

export function createCronRouteService(port: CronRoutePort): CronRouteService {
  return createRouteService(port, cronRouteMethods);
}
