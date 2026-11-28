import { dateTimeFormat } from "../../shared/intlCache.js";

export function currentBudgetMonth() {
  return dateTimeFormat("en-CA", { timeZone: "Asia/Manila", year: "numeric", month: "2-digit" }).format(new Date());
}
