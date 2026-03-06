// mcp-ops/tools/tagging.js — Resource Tagging tools (7 tools)
"use strict";

const CATEGORY = {
  name: "Tagging",
  description:
    "Audit, discover, and enforce AWS resource tags across the entire account " +
    "via the Resource Groups Tagging API. Find resources by tag, detect missing " +
    "tags, list all tag keys, add/remove tags in bulk, and run compliance reports.",
};

const { z } = require("zod");
const {
  GetResourcesCommand,
  GetTagKeysCommand,
  TagResourcesCommand,
  UntagResourcesCommand,
} = require("@aws-sdk/client-resource-groups-tagging-api");

// ─── Helpers ─────────────────────────────────────────────────────────────────

function extractServiceAndType(arn) {
  // arn:aws:service:region:account:resource-type/resource-id
  const parts = arn.split(":");
  const service = parts[2] || "unknown";
  const resourcePart = parts[5] || "";
  const resourceType = resourcePart.includes("/")
    ? resourcePart.split("/")[0]
    : resourcePart.includes(":")
      ? resourcePart.split(":")[0]
      : "";
  return { service, resourceType };
}

function tagsMapToString(tags) {
  return tags.map((t) => `${t.Key}=${t.Value}`).join(", ");
}

// ─── Implementation functions ────────────────────────────────────────────────

async function findByTag(tagging, args) {
  const { tag_key, tag_value, resource_type, max_results = 100 } = args;
  const limit = Math.min(max_results, 500);
  const resources = [];
  let paginationToken;

  do {
    const params = {
      TagFilters: [
        {
          Key: tag_key,
          Values: tag_value ? [tag_value] : [],
        },
      ],
      ResourcesPerPage: 100,
    };
    if (resource_type) params.ResourceTypeFilters = [resource_type];
    if (paginationToken) params.PaginationToken = paginationToken;

    const resp = await tagging.send(new GetResourcesCommand(params));
    for (const r of resp.ResourceTagMappingList || []) {
      resources.push({
        arn: r.ResourceARN,
        tags: (r.Tags || []).reduce((acc, t) => {
          acc[t.Key] = t.Value;
          return acc;
        }, {}),
      });
      if (resources.length >= limit) break;
    }
    paginationToken = resp.PaginationToken;
  } while (paginationToken && resources.length < limit);

  // Group by service
  const byService = {};
  for (const r of resources) {
    const { service, resourceType } = extractServiceAndType(r.arn);
    const key = resourceType ? `${service}:${resourceType}` : service;
    if (!byService[key]) byService[key] = [];
    byService[key].push(r);
  }

  const tagLabel = tag_value ? `${tag_key}=${tag_value}` : `${tag_key} (any value)`;
  let output = `Found ${resources.length} resources with tag ${tagLabel}\n\n`;
  output += "SERVICE:TYPE             | COUNT\n";
  output += "-------------------------|------\n";
  for (const [svc, items] of Object.entries(byService).sort((a, b) => b[1].length - a[1].length)) {
    output += `${svc.padEnd(25)}| ${items.length}\n`;
  }

  const showCount = Math.min(resources.length, 30);
  output += `\nRESOURCE LIST (showing ${showCount} of ${resources.length})\n`;
  output += "ARN                                                              | Tags\n";
  output += "-----------------------------------------------------------------|------\n";
  for (const r of resources.slice(0, showCount)) {
    const tagStr = Object.entries(r.tags).map(([k, v]) => `${k}=${v}`).join(", ");
    output += `${r.arn.substring(0, 65).padEnd(65)}| ${tagStr}\n`;
  }

  return output;
}

async function findUntagged(tagging, args) {
  const { required_tags, resource_types, max_results = 200 } = args;
  if (!required_tags || required_tags.length === 0) {
    return "Error: At least one required tag must be specified.";
  }

  const allResources = [];
  const pageLimit = 2000;
  let paginationToken;

  do {
    const params = { ResourcesPerPage: 100 };
    if (resource_types && resource_types.length > 0) {
      params.ResourceTypeFilters = resource_types;
    }
    if (paginationToken) params.PaginationToken = paginationToken;

    const resp = await tagging.send(new GetResourcesCommand(params));
    allResources.push(...(resp.ResourceTagMappingList || []));
    paginationToken = resp.PaginationToken;
  } while (paginationToken && allResources.length < pageLimit);

  // Filter: find resources missing any required tag
  const nonCompliant = [];
  for (const r of allResources) {
    const tagKeys = (r.Tags || []).map((t) => t.Key);
    const missing = required_tags.filter((req) => !tagKeys.includes(req));
    if (missing.length > 0) {
      nonCompliant.push({ arn: r.ResourceARN, missingTags: missing });
    }
  }

  let output = "Tagging Compliance Scan: Missing Required Tags\n";
  output += `Required tags checked: ${required_tags.join(", ")}\n\n`;
  output += "SUMMARY\n";
  output += `Total resources scanned: ${allResources.length}\n`;
  output += `Compliant (all required tags present): ${allResources.length - nonCompliant.length} (${allResources.length ? ((allResources.length - nonCompliant.length) / allResources.length * 100).toFixed(1) : 0}%)\n`;
  output += `Non-compliant (missing 1+ required tags): ${nonCompliant.length} (${allResources.length ? (nonCompliant.length / allResources.length * 100).toFixed(1) : 0}%)\n\n`;
  output += "Note: Completely untagged resources (zero tags) are not visible to this scan.\n\n";

  // Group by service
  const byService = {};
  for (const r of nonCompliant) {
    const { service } = extractServiceAndType(r.arn);
    if (!byService[service]) byService[service] = [];
    byService[service].push(r);
  }

  output += "NON-COMPLIANT RESOURCES BY SERVICE\n\n";
  let shown = 0;
  for (const [svc, items] of Object.entries(byService).sort((a, b) => b[1].length - a[1].length)) {
    output += `${svc} (${items.length} non-compliant)\n`;
    for (const item of items.slice(0, Math.min(10, max_results - shown))) {
      output += `  ${item.arn} | Missing: ${item.missingTags.join(", ")}\n`;
      shown++;
    }
    if (items.length > 10) output += `  ... (${items.length - 10} more)\n`;
    output += "\n";
    if (shown >= max_results) break;
  }

  return output;
}

async function getResourceTags(tagging, args) {
  const { resource_arns } = args;
  const resp = await tagging.send(
    new GetResourcesCommand({ ResourceARNList: resource_arns })
  );

  const found = new Map();
  for (const r of resp.ResourceTagMappingList || []) {
    found.set(r.ResourceARN, r.Tags || []);
  }

  let output = `Tags for ${resource_arns.length} resource(s):\n\n`;
  for (const arn of resource_arns) {
    output += `${arn}\n`;
    const tags = found.get(arn);
    if (tags && tags.length > 0) {
      for (const t of tags) {
        output += `  ${t.Key.padEnd(20)} = ${t.Value}\n`;
      }
    } else {
      output += "  (No tags found — resource may be untagged or ARN is incorrect)\n";
    }
    output += "\n";
  }

  return output;
}

async function tagResources(tagging, args) {
  const { resource_arns, tags, dry_run = false } = args;

  const tagEntries = Object.entries(tags);
  if (dry_run) {
    let output = "DRY RUN — No changes applied.\n\n";
    output += `The following tags would be ADDED or UPDATED on ${resource_arns.length} resource(s):\n\n`;
    for (const [k, v] of tagEntries) {
      output += `  ${k.padEnd(20)} = ${v}\n`;
    }
    output += "\nResources that would be modified:\n";
    resource_arns.forEach((arn, i) => {
      output += `  ${i + 1}. ${arn}\n`;
    });
    output += "\nTo apply, call tag_resources again with dry_run=false.\n";
    return output;
  }

  const resp = await tagging.send(
    new TagResourcesCommand({
      ResourceARNList: resource_arns,
      Tags: tags,
    })
  );

  const failures = resp.FailedResourcesMap || {};
  const failCount = Object.keys(failures).length;
  const successCount = resource_arns.length - failCount;

  let output = `Tag operation complete. Applied tags to ${resource_arns.length} resource(s).\n\n`;
  output += "Tags applied:\n";
  for (const [k, v] of tagEntries) {
    output += `  ${k.padEnd(20)} = ${v}\n`;
  }
  output += "\nRESULTS\n";
  output += "ARN                                                              | STATUS  | ERROR\n";
  output += "-----------------------------------------------------------------|---------|------\n";
  for (const arn of resource_arns) {
    if (failures[arn]) {
      const err = failures[arn];
      output += `${arn.substring(0, 65).padEnd(65)}| FAILED  | ${err.ErrorCode}: ${err.ErrorMessage}\n`;
    } else {
      output += `${arn.substring(0, 65).padEnd(65)}| SUCCESS |\n`;
    }
  }
  output += `\nSummary: ${successCount} succeeded, ${failCount} failed\n`;

  return output;
}

async function untagResources(tagging, args) {
  const { resource_arns, tag_keys, dry_run = false } = args;

  if (dry_run) {
    let output = "DRY RUN — No changes applied.\n\n";
    output += `The following tag keys would be REMOVED from ${resource_arns.length} resource(s):\n`;
    for (const k of tag_keys) {
      output += `  - ${k}\n`;
    }
    output += "\nResources that would be modified:\n";
    resource_arns.forEach((arn, i) => {
      output += `  ${i + 1}. ${arn}\n`;
    });
    output += "\nTo apply, call untag_resources again with dry_run=false.\n";
    return output;
  }

  const resp = await tagging.send(
    new UntagResourcesCommand({
      ResourceARNList: resource_arns,
      TagKeys: tag_keys,
    })
  );

  const failures = resp.FailedResourcesMap || {};
  const failCount = Object.keys(failures).length;
  const successCount = resource_arns.length - failCount;

  let output = "Untag operation complete.\n\n";
  output += `Tag keys removed: ${tag_keys.join(", ")}\n\n`;
  output += "RESULTS\n";
  output += "ARN                                                              | STATUS  | ERROR\n";
  output += "-----------------------------------------------------------------|---------|------\n";
  for (const arn of resource_arns) {
    if (failures[arn]) {
      const err = failures[arn];
      output += `${arn.substring(0, 65).padEnd(65)}| FAILED  | ${err.ErrorCode}: ${err.ErrorMessage}\n`;
    } else {
      output += `${arn.substring(0, 65).padEnd(65)}| SUCCESS |\n`;
    }
  }
  output += `\nSummary: ${successCount} succeeded, ${failCount} failed\n`;

  return output;
}

async function listTagKeys(tagging) {
  const keys = [];
  let paginationToken;

  do {
    const params = {};
    if (paginationToken) params.PaginationToken = paginationToken;
    const resp = await tagging.send(new GetTagKeysCommand(params));
    keys.push(...(resp.TagKeys || []));
    paginationToken = resp.PaginationToken;
  } while (paginationToken);

  // Detect case-insensitive duplicates
  const lowerMap = {};
  for (const key of keys) {
    const lower = key.toLowerCase();
    if (!lowerMap[lower]) lowerMap[lower] = [];
    lowerMap[lower].push(key);
  }
  const duplicates = Object.values(lowerMap).filter((v) => v.length > 1);

  const awsManaged = keys.filter((k) => k.startsWith("aws:"));
  const userKeys = keys.filter((k) => !k.startsWith("aws:"));

  let output = `Tag keys in use across this account: ${keys.length} unique keys\n\n`;
  output += "USER-DEFINED KEYS\n";
  output += "KEY NAME\n";
  output += "-------------------------\n";
  for (const k of userKeys.sort()) {
    output += `${k}\n`;
  }
  if (awsManaged.length > 0) {
    output += `\nAWS-MANAGED KEYS (${awsManaged.length} keys, read-only)\n`;
    for (const k of awsManaged.sort()) {
      output += `  ${k}\n`;
    }
  }
  if (duplicates.length > 0) {
    output += "\nPossible naming inconsistencies detected:\n";
    for (const group of duplicates) {
      output += `  ${group.join(" / ")} — consider standardizing\n`;
    }
  }

  return output;
}

async function enforceTaggingPolicy(tagging, args) {
  const {
    required_tags = ["Environment", "Owner", "Project", "CostCenter", "ManagedBy"],
    resource_types,
    show_compliant = false,
    max_non_compliant = 50,
  } = args;

  const allResources = [];
  const resourceCap = 5000;
  let paginationToken;

  do {
    const params = { ResourcesPerPage: 100 };
    if (resource_types && resource_types.length > 0) {
      params.ResourceTypeFilters = resource_types;
    }
    if (paginationToken) params.PaginationToken = paginationToken;

    const resp = await tagging.send(new GetResourcesCommand(params));
    allResources.push(...(resp.ResourceTagMappingList || []));
    paginationToken = resp.PaginationToken;
    if (allResources.length % 500 < 100) {
      console.log(`[tagging] Scanned ${allResources.length} resources...`);
    }
  } while (paginationToken && allResources.length < resourceCap);

  const compliant = [];
  const nonCompliant = [];
  const missingCounts = {};
  for (const req of required_tags) missingCounts[req] = 0;

  for (const r of allResources) {
    const tagKeys = (r.Tags || []).map((t) => t.Key);
    const missing = required_tags.filter((req) => !tagKeys.includes(req));
    if (missing.length === 0) {
      compliant.push(r);
    } else {
      nonCompliant.push({
        arn: r.ResourceARN,
        missingTags: missing,
      });
      for (const m of missing) missingCounts[m]++;
    }
  }

  // Group non-compliant by service
  const byService = {};
  const serviceStats = {};
  for (const r of allResources) {
    const { service } = extractServiceAndType(r.ResourceARN || r.arn);
    if (!serviceStats[service]) serviceStats[service] = { scanned: 0, compliant: 0, nonCompliant: 0 };
    serviceStats[service].scanned++;
  }
  for (const r of compliant) {
    const { service } = extractServiceAndType(r.ResourceARN);
    if (serviceStats[service]) serviceStats[service].compliant++;
  }
  for (const r of nonCompliant) {
    const { service } = extractServiceAndType(r.arn);
    if (serviceStats[service]) serviceStats[service].nonCompliant++;
    if (!byService[service]) byService[service] = [];
    byService[service].push(r);
  }

  const total = allResources.length;
  const compRate = total ? ((compliant.length / total) * 100).toFixed(1) : "0.0";
  const ncRate = total ? ((nonCompliant.length / total) * 100).toFixed(1) : "0.0";

  let output = "Tagging Policy Compliance Report\n";
  output += `Generated: ${new Date().toISOString()}\n`;
  output += `Required tags: ${required_tags.join(", ")}\n\n`;
  output += "EXECUTIVE SUMMARY\n";
  output += `Total resources scanned:     ${total}${total >= resourceCap ? " (cap reached — results may be incomplete)" : ""}\n`;
  output += `Compliant (all ${required_tags.length} tags):      ${compliant.length}  (${compRate}%)\n`;
  output += `Non-compliant (missing 1+):  ${nonCompliant.length}  (${ncRate}%)\n\n`;

  // Service breakdown table
  output += "COMPLIANCE BY SERVICE\n";
  output += "SERVICE              | SCANNED | COMPLIANT | NON-COMPLIANT | RATE\n";
  output += "---------------------|---------|-----------|---------------|------\n";
  for (const [svc, stats] of Object.entries(serviceStats).sort((a, b) => b[1].nonCompliant - a[1].nonCompliant)) {
    const rate = stats.scanned ? ((stats.compliant / stats.scanned) * 100).toFixed(1) : "N/A";
    output += `${svc.padEnd(21)}| ${String(stats.scanned).padStart(7)} | ${String(stats.compliant).padStart(9)} | ${String(stats.nonCompliant).padStart(13)} | ${rate}%\n`;
  }

  // Top missing tags
  output += "\nTOP MISSING TAGS\n";
  output += "TAG KEY      | MISSING FROM   | % OF SCANNED\n";
  output += "-------------|----------------|-------------\n";
  for (const [tag, count] of Object.entries(missingCounts).sort((a, b) => b[1] - a[1])) {
    const pct = total ? ((count / total) * 100).toFixed(1) : "0.0";
    output += `${tag.padEnd(13)}| ${String(count).padStart(4)} resources | ${pct}%\n`;
  }

  // Non-compliant detail
  output += `\nNON-COMPLIANT RESOURCES (showing ${Math.min(nonCompliant.length, max_non_compliant)} of ${nonCompliant.length})\n\n`;
  let shown = 0;
  for (const [svc, items] of Object.entries(byService).sort((a, b) => b[1].length - a[1].length)) {
    if (shown >= max_non_compliant) break;
    output += `${svc} (${items.length} non-compliant)\n`;
    for (const item of items) {
      if (shown >= max_non_compliant) break;
      output += `  ${item.arn} | Missing: ${item.missingTags.join(", ")}\n`;
      shown++;
    }
    output += "\n";
  }

  return output;
}

// ─── Tool Registration ───────────────────────────────────────────────────────

function registerTools(server, clients) {
  const { tagging } = clients;

  server.tool(
    "find_by_tag",
    "Find AWS resources by tag key/value pair. Optionally filter by resource type.",
    {
      tag_key: z.string().describe("Tag key to search for (e.g., 'Environment')"),
      tag_value: z
        .string()
        .optional()
        .describe(
          "Tag value to match (e.g., 'prod'). Omit to find all resources " +
          "that have this key regardless of value."
        ),
      resource_type: z
        .string()
        .optional()
        .describe(
          "Filter by resource type prefix. Format: 'service' or " +
          "'service:resourceType'. Examples: 'ec2', 'ecs:service', " +
          "'lambda:function', 's3'. Omit to search all resource types."
        ),
      max_results: z
        .number()
        .optional()
        .describe("Maximum resources to return (default: 100, max: 500)"),
    },
    async (args) => {
      const result = await findByTag(tagging, args);
      return { content: [{ type: "text", text: result }] };
    }
  );

  server.tool(
    "find_untagged",
    "Find resources missing required tags. Returns compliance summary grouped by service.",
    {
      required_tags: z
        .array(z.string())
        .describe(
          "List of tag keys that must be present. " +
          "Example: ['Environment', 'Owner', 'CostCenter', 'Project']"
        ),
      resource_types: z
        .array(z.string())
        .optional()
        .describe(
          "Limit scan to specific resource type prefixes " +
          "(e.g., ['ec2', 'lambda:function', 'ecs:service']). " +
          "Omit to scan all resource types."
        ),
      max_results: z
        .number()
        .optional()
        .describe("Maximum non-compliant resources to return (default: 200)"),
    },
    async (args) => {
      const result = await findUntagged(tagging, args);
      return { content: [{ type: "text", text: result }] };
    }
  );

  server.tool(
    "get_resource_tags",
    "Get all tags for specific resource ARNs. Lookup tool for known ARNs.",
    {
      resource_arns: z
        .array(z.string())
        .min(1)
        .max(100)
        .describe(
          "One or more resource ARNs to look up. Maximum 100 per call."
        ),
    },
    async (args) => {
      const result = await getResourceTags(tagging, args);
      return { content: [{ type: "text", text: result }] };
    }
  );

  server.tool(
    "tag_resources",
    "Add or update tags on resource ARNs (batch, max 20). Use dry_run=true first to preview.",
    {
      resource_arns: z
        .array(z.string())
        .min(1)
        .max(20)
        .describe("Resource ARNs to tag. Maximum 20 per call (API limit)."),
      tags: z
        .record(z.string())
        .describe(
          "Tags to add or update as key-value pairs. " +
          "Example: {'Environment': 'prod', 'Owner': 'platform-team'}"
        ),
      dry_run: z
        .boolean()
        .optional()
        .default(false)
        .describe(
          "If true, show what would be tagged without applying changes. " +
          "ALWAYS call with dry_run=true first, then confirm."
        ),
    },
    async (args) => {
      const result = await tagResources(tagging, args);
      return { content: [{ type: "text", text: result }] };
    }
  );

  server.tool(
    "untag_resources",
    "Remove tag keys from resource ARNs (batch, max 20). Use dry_run=true first to preview.",
    {
      resource_arns: z
        .array(z.string())
        .min(1)
        .max(20)
        .describe("Resource ARNs to remove tags from. Maximum 20 per call."),
      tag_keys: z
        .array(z.string())
        .min(1)
        .describe(
          "Tag keys to remove. Only these keys are removed; " +
          "other tags on the resource are preserved."
        ),
      dry_run: z
        .boolean()
        .optional()
        .default(false)
        .describe("If true, show what would be removed without applying changes."),
    },
    async (args) => {
      const result = await untagResources(tagging, args);
      return { content: [{ type: "text", text: result }] };
    }
  );

  server.tool(
    "list_tag_keys",
    "List all tag keys in use across the account. Detects naming inconsistencies.",
    {},
    async () => {
      const result = await listTagKeys(tagging);
      return { content: [{ type: "text", text: result }] };
    }
  );

  server.tool(
    "enforce_tagging_policy",
    "Run account-wide tagging compliance check. Returns report with totals, per-service breakdown, and non-compliant resources.",
    {
      required_tags: z
        .array(z.string())
        .optional()
        .describe(
          "Tag keys every resource must have. " +
          "Default: ['Environment', 'Owner', 'Project', 'CostCenter', 'ManagedBy']"
        ),
      resource_types: z
        .array(z.string())
        .optional()
        .describe(
          "Limit scan to specific resource type prefixes. " +
          "Omit to scan all types (may take 15-30s)."
        ),
      show_compliant: z
        .boolean()
        .optional()
        .default(false)
        .describe("If true, also list compliant resources."),
      max_non_compliant: z
        .number()
        .optional()
        .default(50)
        .describe("Max non-compliant resources to list in detail (default: 50)."),
    },
    async (args) => {
      const result = await enforceTaggingPolicy(tagging, args);
      return { content: [{ type: "text", text: result }] };
    }
  );
}

module.exports = { CATEGORY, registerTools };
