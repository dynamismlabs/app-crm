import type { Application } from "@app-builder/core";
import { appConfig } from "../app.config";
import { CRM_MIGRATIONS } from "./crm/domain/migrations";
import { HUB_TOOLS } from "./crm/runtime";
import { crmJobs, crmKitActions, crmRecords, crmSources, crmViews } from "./crm/kit";
import { exportCrm } from "./crm/export";
import { crmPrompts } from "./crm/prompts";

/**
 * CRM on App Builder. The actions, views, job and sources come from
 * src/crm (CRM's own code from Ri, plus kit.ts, which adapts it).
 */
export const application: Application = {
  config: appConfig,
  actions: crmKitActions,
  views: crmViews,
  // CRM's three skills from Ri, offered as MCP prompts (src/crm/prompts.ts).
  prompts: crmPrompts,
  sources: crmSources,
  records: crmRecords,
  jobs: crmJobs,
  connectors: {
    purpose: "to keep track of the people you write to and meet, from your mail and calendar",
    capabilities: ["mail.read", "calendar.read"],
    // Gmail's history and Calendar's sync tokens keep updates small, and Ri's
    // own services do follow-up tasks and the optional AI. CRM calls these by name.
    tools: Object.values(HUB_TOOLS).filter((name) => !["gmail__search_messages", "gmail__get_message"].includes(name)),
  },
  migrations: CRM_MIGRATIONS,
  exportData: exportCrm,
};
