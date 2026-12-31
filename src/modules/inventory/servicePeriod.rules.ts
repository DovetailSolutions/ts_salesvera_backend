// How often a service is billed (sub_categories.servicePeriod, migration
// 0081). Only a service has one; a product never does.
import { ServiceError } from "../shared/serviceError";

export const SERVICE_PERIODS = ["monthly", "quarterly", "half_yearly", "yearly"] as const;
export type ServicePeriod = (typeof SERVICE_PERIODS)[number];

/**
 * The request's value: undefined = not sent (leave as is), null = clear it,
 * otherwise one of SERVICE_PERIODS. Anything else is refused.
 */
export const parseServicePeriod = (raw: unknown): ServicePeriod | null | undefined => {
  if (raw === undefined) return undefined;
  if (raw === null || raw === "" || raw === "null") return null;
  const v = String(raw).trim().toLowerCase();
  if (!(SERVICE_PERIODS as readonly string[]).includes(v)) {
    throw new ServiceError("servicePeriod must be monthly, quarterly, half_yearly or yearly", 400, { field: "servicePeriod" });
  }
  return v as ServicePeriod;
};

/**
 * What to store, given the item's type after this save and the request's
 * period. A product never keeps a period (switching to Product clears it);
 * sending one for a product is refused.
 *   returns undefined → don't touch the column
 */
export const servicePeriodToSave = (
  itemType: string | null | undefined,
  period: ServicePeriod | null | undefined,
  currentPeriod: string | null | undefined = null
): ServicePeriod | null | undefined => {
  if (itemType !== "service") {
    if (period) throw new ServiceError("Only a service has a billing period", 400, { field: "servicePeriod", code: "PERIOD_ONLY_FOR_SERVICE" });
    return currentPeriod ? null : undefined;
  }
  return period;
};
