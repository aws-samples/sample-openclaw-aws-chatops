// mcp-ops/tools/audit.js — CloudTrail Change Audit tools (6 tools)
"use strict";

const CATEGORY = {
  name: "Change Audit",
  description:
    "Answer 'who changed what and when?' by querying AWS CloudTrail. Reconstruct " +
    "resource change timelines, investigate user activity, find unauthorized " +
    "modifications, and surface anomalous API behavior. Read-only — all tools " +
    "query CloudTrail management events without modifying any resources.",
};

const { z } = require("zod");
const {
  LookupEventsCommand,
} = require("@aws-sdk/client-cloudtrail");

// ─── Helpers ─────────────────────────────────────────────────────────────────

const READ_PREFIXES = /^(Describe|List|Get|Head|Batch|Check)/i;

function parseEvent(event) {
  let detail = {};
  try {
    detail = JSON.parse(event.CloudTrailEvent || "{}");
  } catch (_) {
    // malformed JSON — use what we have
  }

  return {
    timestamp: event.EventTime
      ? new Date(event.EventTime).toISOString()
      : "unknown",
    event_name: event.EventName || detail.eventName || "unknown",
    event_source: event.EventSource || detail.eventSource || "",
    username: event.Username || detail.userIdentity?.userName || detail.userIdentity?.principalId || "unknown",
    user_type: detail.userIdentity?.type || "",
    source_ip: detail.sourceIPAddress || "",
    region: detail.awsRegion || "",
    error_code: detail.errorCode || null,
    error_message: detail.errorMessage || null,
    resources: (event.Resources || []).map((r) => ({
      type: r.ResourceType || "",
      name: r.ResourceName || "",
    })),
    read_only: detail.readOnly || false,
  };
}

function formatEventsTable(events) {
  if (events.length === 0) return "No events found.\n";

  let output = "TIMESTAMP                | ACTOR                     | ACTION                          | RESOURCE          | RESULT\n";
  output += "-------------------------|---------------------------|---------------------------------|-------------------|-------\n";

  for (const e of events) {
    const time = e.timestamp.substring(0, 19).replace("T", " ");
    const actor = e.username.substring(0, 25).padEnd(26);
    const action = e.event_name.padEnd(32);
    const resource =
      e.resources.length > 0
        ? e.resources[0].name.substring(0, 18)
        : "";
    const result = e.error_code
      ? `DENIED: ${e.error_code}`
      : "Success";
    output += `${time.padEnd(25)}| ${actor}| ${action}| ${resource.padEnd(18)}| ${result}\n`;
  }

  return output;
}

async function paginateLookup(cloudtrail, params, maxEvents) {
  const events = [];
  let nextToken;

  do {
    const callParams = { ...params, MaxResults: 50 };
    if (nextToken) callParams.NextToken = nextToken;

    const resp = await cloudtrail.send(new LookupEventsCommand(callParams));
    for (const event of resp.Events || []) {
      events.push(parseEvent(event));
      if (events.length >= maxEvents) return events;
    }
    nextToken = resp.NextToken;
  } while (nextToken && events.length < maxEvents);

  return events;
}

// ─── Implementation functions ────────────────────────────────────────────────

async function cloudtrailLookupEvents(cloudtrail, args) {
  const {
    event_name,
    resource_name,
    resource_type,
    username,
    hours_back = 24,
    max_events = 50,
  } = args;

  // Must have at least one filter
  if (!event_name && !resource_name && !resource_type && !username) {
    return "Error: At least one filter is required (event_name, resource_name, resource_type, or username).";
  }

  const hoursClamp = Math.min(hours_back, 2160); // 90 days max
  const endTime = new Date();
  const startTime = new Date(endTime.getTime() - hoursClamp * 3600 * 1000);
  const limit = Math.min(max_events, 200);

  // CloudTrail only supports one LookupAttribute per call
  // Priority: event_name > resource_name > username > resource_type
  const lookupAttrs = [];
  const clientFilters = {};

  if (event_name) {
    lookupAttrs.push({ AttributeKey: "EventName", AttributeValue: event_name });
    if (resource_name) clientFilters.resource_name = resource_name;
    if (username) clientFilters.username = username;
  } else if (resource_name) {
    lookupAttrs.push({ AttributeKey: "ResourceName", AttributeValue: resource_name });
    if (username) clientFilters.username = username;
  } else if (username) {
    lookupAttrs.push({ AttributeKey: "Username", AttributeValue: username });
  } else if (resource_type) {
    lookupAttrs.push({ AttributeKey: "ResourceType", AttributeValue: resource_type });
  }

  const params = {
    LookupAttributes: lookupAttrs,
    StartTime: startTime,
    EndTime: endTime,
  };

  let events = await paginateLookup(cloudtrail, params, limit);

  // Apply client-side filters
  if (clientFilters.resource_name) {
    events = events.filter((e) =>
      e.resources.some((r) =>
        r.name.toLowerCase().includes(clientFilters.resource_name.toLowerCase())
      )
    );
  }
  if (clientFilters.username) {
    events = events.filter((e) =>
      e.username.toLowerCase().includes(clientFilters.username.toLowerCase())
    );
  }

  let output = `CloudTrail Event Lookup\n`;
  output += `Time range: last ${hoursClamp} hours\n`;
  output += `Filters: ${lookupAttrs.map((a) => `${a.AttributeKey}=${a.AttributeValue}`).join(", ")}`;
  if (Object.keys(clientFilters).length > 0) {
    output += ` + client-side: ${Object.entries(clientFilters).map(([k, v]) => `${k}=${v}`).join(", ")}`;
  }
  output += `\nEvents found: ${events.length}${events.length >= limit ? " (limit reached — narrow time range for more)" : ""}\n\n`;
  output += formatEventsTable(events);

  return output;
}

async function cloudtrailWhoChanged(cloudtrail, args) {
  const {
    resource,
    resource_type,
    hours_back = 168,
    include_reads = false,
    max_events = 100,
  } = args;

  const hoursClamp = Math.min(hours_back, 2160);
  const endTime = new Date();
  const startTime = new Date(endTime.getTime() - hoursClamp * 3600 * 1000);
  const limit = Math.min(max_events, 200);

  const params = {
    LookupAttributes: [
      { AttributeKey: "ResourceName", AttributeValue: resource },
    ],
    StartTime: startTime,
    EndTime: endTime,
  };

  let events = await paginateLookup(cloudtrail, params, limit);

  // Filter out reads unless requested
  if (!include_reads) {
    events = events.filter((e) => !READ_PREFIXES.test(e.event_name));
  }

  // Filter by resource type if specified
  if (resource_type) {
    events = events.filter((e) =>
      e.resources.some((r) => r.type === resource_type)
    );
  }

  // Sort chronologically
  events.sort((a, b) => a.timestamp.localeCompare(b.timestamp));

  let output = `Change Timeline for: ${resource}\n`;
  output += `Time range: last ${hoursClamp} hours (${(hoursClamp / 24).toFixed(0)} days)\n`;
  output += `Showing: ${include_reads ? "all events" : "mutations only (excluding reads)"}\n`;
  output += `Changes found: ${events.length}\n\n`;

  if (events.length === 0) {
    output += "No state-changing events found for this resource in the time window.\n";
    if (!include_reads) {
      output += "Tip: Try with include_reads=true to see if any read-only calls exist.\n";
    }
    return output;
  }

  // Group by day
  let currentDay = "";
  for (const e of events) {
    const day = e.timestamp.substring(0, 10);
    if (day !== currentDay) {
      currentDay = day;
      output += `\n--- ${day} ---\n`;
    }
    const time = e.timestamp.substring(11, 19);
    const result = e.error_code ? `DENIED (${e.error_code})` : "OK";
    output += `  ${time}  ${e.username.padEnd(25)} ${e.event_name.padEnd(35)} ${result}\n`;
    if (e.source_ip) output += `           from ${e.source_ip}\n`;
  }

  return output;
}

async function cloudtrailUserActivity(cloudtrail, args) {
  const {
    principal,
    hours_back = 24,
    event_name,
    exclude_reads = false,
    max_events = 100,
  } = args;

  const hoursClamp = Math.min(hours_back, 2160);
  const endTime = new Date();
  const startTime = new Date(endTime.getTime() - hoursClamp * 3600 * 1000);
  const limit = Math.min(max_events, 200);

  const params = {
    LookupAttributes: [
      { AttributeKey: "Username", AttributeValue: principal },
    ],
    StartTime: startTime,
    EndTime: endTime,
  };

  let events = await paginateLookup(cloudtrail, params, limit);

  if (event_name) {
    events = events.filter((e) =>
      e.event_name.toLowerCase().includes(event_name.toLowerCase())
    );
  }
  if (exclude_reads) {
    events = events.filter((e) => !READ_PREFIXES.test(e.event_name));
  }

  // Sort chronologically
  events.sort((a, b) => a.timestamp.localeCompare(b.timestamp));

  // Summarize by service
  const byService = {};
  for (const e of events) {
    const svc = e.event_source.replace(".amazonaws.com", "");
    if (!byService[svc]) byService[svc] = { total: 0, denied: 0, actions: new Set() };
    byService[svc].total++;
    if (e.error_code) byService[svc].denied++;
    byService[svc].actions.add(e.event_name);
  }

  let output = `Activity Report for: ${principal}\n`;
  output += `Time range: last ${hoursClamp} hours\n`;
  output += `Total API calls: ${events.length}\n`;
  output += `Denied calls: ${events.filter((e) => e.error_code).length}\n\n`;

  // Service summary
  output += "ACTIVITY BY SERVICE\n";
  output += "SERVICE                  | CALLS | DENIED | UNIQUE ACTIONS\n";
  output += "-------------------------|-------|--------|---------------\n";
  for (const [svc, stats] of Object.entries(byService).sort((a, b) => b[1].total - a[1].total)) {
    output += `${svc.padEnd(25)}| ${String(stats.total).padStart(5)} | ${String(stats.denied).padStart(6)} | ${stats.actions.size}\n`;
  }

  output += "\nDETAILED TIMELINE\n";
  output += formatEventsTable(events);

  return output;
}

async function cloudtrailResourceTimeline(cloudtrail, args) {
  const {
    resource_arn,
    hours_back = 168,
    max_events = 100,
  } = args;

  const hoursClamp = Math.min(hours_back, 2160);
  const endTime = new Date();
  const startTime = new Date(endTime.getTime() - hoursClamp * 3600 * 1000);
  const limit = Math.min(max_events, 200);

  // Try with full ARN first, then extract resource name if needed
  let resourceName = resource_arn;
  if (resource_arn.startsWith("arn:")) {
    const parts = resource_arn.split(/[/:]/);
    resourceName = parts[parts.length - 1];
  }

  const params = {
    LookupAttributes: [
      { AttributeKey: "ResourceName", AttributeValue: resourceName },
    ],
    StartTime: startTime,
    EndTime: endTime,
  };

  let events = await paginateLookup(cloudtrail, params, limit);

  // Only mutations
  events = events.filter((e) => !READ_PREFIXES.test(e.event_name));

  // Sort chronologically
  events.sort((a, b) => a.timestamp.localeCompare(b.timestamp));

  let output = `Resource State Timeline: ${resource_arn}\n`;
  output += `Lookup key: ${resourceName}\n`;
  output += `Time range: last ${hoursClamp} hours (${(hoursClamp / 24).toFixed(0)} days)\n`;
  output += `State changes found: ${events.length}\n\n`;

  if (events.length === 0) {
    output += "No state-changing events found. The resource may not have been modified in this time window.\n";
    return output;
  }

  // Build timeline
  output += "STATE CHANGE TIMELINE\n\n";
  for (let i = 0; i < events.length; i++) {
    const e = events[i];
    const time = e.timestamp.replace("T", " ").substring(0, 19);
    const result = e.error_code ? `FAILED (${e.error_code})` : "SUCCESS";
    output += `${i + 1}. [${time}] ${e.event_name}\n`;
    output += `   Actor: ${e.username}${e.user_type ? ` (${e.user_type})` : ""}\n`;
    output += `   Source: ${e.source_ip || "unknown"}\n`;
    output += `   Result: ${result}\n`;
    if (e.error_message) output += `   Error: ${e.error_message}\n`;
    output += "\n";
  }

  return output;
}

async function cloudtrailUnusualActivity(cloudtrail, args) {
  const { hours_back = 24, max_events = 50 } = args;

  const hoursClamp = Math.min(hours_back, 2160);
  const endTime = new Date();
  const startTime = new Date(endTime.getTime() - hoursClamp * 3600 * 1000);
  const limit = Math.min(max_events, 200);

  // Look for events that are commonly associated with suspicious activity
  const suspiciousPatterns = [
    "ConsoleLogin",
    "CreateUser",
    "CreateAccessKey",
    "AttachUserPolicy",
    "AttachRolePolicy",
    "PutRolePolicy",
    "CreateRole",
    "AssumeRole",
    "UpdateAssumeRolePolicy",
    "DeleteTrail",
    "StopLogging",
    "PutBucketPolicy",
    "DeleteBucketPolicy",
    "AuthorizeSecurityGroupIngress",
    "CreateKeyPair",
    "RunInstances",
  ];

  // Query for each suspicious event type and collect
  const allEvents = [];
  for (const eventName of suspiciousPatterns) {
    try {
      const params = {
        LookupAttributes: [
          { AttributeKey: "EventName", AttributeValue: eventName },
        ],
        StartTime: startTime,
        EndTime: endTime,
        MaxResults: 10,
      };
      const resp = await cloudtrail.send(new LookupEventsCommand(params));
      for (const event of resp.Events || []) {
        allEvents.push(parseEvent(event));
      }
    } catch (_) {
      // Skip throttled or errored lookups
    }
    if (allEvents.length >= limit) break;
  }

  // Also check for denied API calls (potential credential probing)
  try {
    const params = {
      StartTime: startTime,
      EndTime: endTime,
      MaxResults: 50,
    };
    const resp = await cloudtrail.send(new LookupEventsCommand(params));
    for (const event of resp.Events || []) {
      const parsed = parseEvent(event);
      if (parsed.error_code === "AccessDenied" || parsed.error_code === "UnauthorizedAccess") {
        allEvents.push(parsed);
      }
    }
  } catch (_) {
    // Skip
  }

  // Deduplicate
  const seen = new Set();
  const unique = [];
  for (const e of allEvents) {
    const key = `${e.timestamp}:${e.event_name}:${e.username}`;
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(e);
    }
  }

  // Sort by time
  unique.sort((a, b) => b.timestamp.localeCompare(a.timestamp));

  let output = `Unusual Activity Report\n`;
  output += `Time range: last ${hoursClamp} hours\n`;
  output += `Suspicious patterns checked: ${suspiciousPatterns.length}\n`;
  output += `Events found: ${unique.length}\n\n`;

  if (unique.length === 0) {
    output += "No unusual activity detected in the specified time window.\n";
    return output;
  }

  // Categorize
  const iamEvents = unique.filter((e) => e.event_source.includes("iam"));
  const secEvents = unique.filter(
    (e) =>
      e.event_name.includes("SecurityGroup") ||
      e.event_name.includes("BucketPolicy")
  );
  const authEvents = unique.filter(
    (e) =>
      e.event_name === "ConsoleLogin" ||
      e.error_code === "AccessDenied"
  );
  const otherEvents = unique.filter(
    (e) =>
      !iamEvents.includes(e) &&
      !secEvents.includes(e) &&
      !authEvents.includes(e)
  );

  if (iamEvents.length > 0) {
    output += `IAM CHANGES (${iamEvents.length} events)\n`;
    output += formatEventsTable(iamEvents);
    output += "\n";
  }
  if (secEvents.length > 0) {
    output += `SECURITY CONFIG CHANGES (${secEvents.length} events)\n`;
    output += formatEventsTable(secEvents);
    output += "\n";
  }
  if (authEvents.length > 0) {
    output += `AUTHENTICATION EVENTS (${authEvents.length} events)\n`;
    output += formatEventsTable(authEvents);
    output += "\n";
  }
  if (otherEvents.length > 0) {
    output += `OTHER NOTABLE EVENTS (${otherEvents.length} events)\n`;
    output += formatEventsTable(otherEvents);
  }

  return output;
}

async function cloudtrailFailedAuth(cloudtrail, args) {
  const { hours_back = 24, max_events = 100 } = args;

  const hoursClamp = Math.min(hours_back, 2160);
  const endTime = new Date();
  const startTime = new Date(endTime.getTime() - hoursClamp * 3600 * 1000);
  const limit = Math.min(max_events, 200);

  // Look for ConsoleLogin events
  const params = {
    LookupAttributes: [
      { AttributeKey: "EventName", AttributeValue: "ConsoleLogin" },
    ],
    StartTime: startTime,
    EndTime: endTime,
  };

  const events = await paginateLookup(cloudtrail, params, limit);

  // Filter to failures
  const failures = events.filter(
    (e) => e.error_code || e.event_name === "ConsoleLogin"
  );

  // Also look for AccessDenied events across all actions
  const accessDenied = [];
  try {
    const adParams = {
      StartTime: startTime,
      EndTime: endTime,
      MaxResults: 50,
    };
    const resp = await cloudtrail.send(new LookupEventsCommand(adParams));
    for (const event of resp.Events || []) {
      const parsed = parseEvent(event);
      if (
        parsed.error_code === "AccessDenied" ||
        parsed.error_code === "Client.UnauthorizedAccess" ||
        parsed.error_code === "UnauthorizedAccess"
      ) {
        accessDenied.push(parsed);
      }
    }
  } catch (_) {
    // Skip
  }

  // Combine and deduplicate
  const all = [...failures, ...accessDenied];
  const seen = new Set();
  const unique = [];
  for (const e of all) {
    const key = `${e.timestamp}:${e.event_name}:${e.username}`;
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(e);
    }
  }

  unique.sort((a, b) => b.timestamp.localeCompare(a.timestamp));

  // Group by principal
  const byPrincipal = {};
  for (const e of unique) {
    if (!byPrincipal[e.username]) byPrincipal[e.username] = { count: 0, ips: new Set(), events: [] };
    byPrincipal[e.username].count++;
    if (e.source_ip) byPrincipal[e.username].ips.add(e.source_ip);
    byPrincipal[e.username].events.push(e);
  }

  let output = `Failed Authentication & Access Denied Report\n`;
  output += `Time range: last ${hoursClamp} hours\n`;
  output += `Total events: ${unique.length}\n`;
  output += `Unique principals: ${Object.keys(byPrincipal).length}\n\n`;

  if (unique.length === 0) {
    output += "No failed authentication or access denied events found.\n";
    return output;
  }

  output += "SUMMARY BY PRINCIPAL\n";
  output += "PRINCIPAL                 | FAILURES | SOURCE IPs\n";
  output += "--------------------------|----------|----------\n";
  for (const [principal, data] of Object.entries(byPrincipal).sort((a, b) => b[1].count - a[1].count)) {
    output += `${principal.padEnd(26)}| ${String(data.count).padStart(8)} | ${[...data.ips].join(", ")}\n`;
  }

  output += "\nDETAILED EVENTS\n";
  output += formatEventsTable(unique.slice(0, 50));

  return output;
}

// ─── Tool Registration ───────────────────────────────────────────────────────

function registerTools(server, clients) {
  const { cloudtrail } = clients;

  server.tool(
    "cloudtrail_lookup_events",
    "Look up CloudTrail management events by event name, resource, user, or type. Supports one primary filter with optional client-side filters.",
    {
      event_name: z
        .string()
        .optional()
        .describe(
          'CloudTrail event name (e.g., "DeleteBucket", "UpdateStack", "PutBucketPolicy")'
        ),
      resource_name: z
        .string()
        .optional()
        .describe(
          'Resource name or ID (e.g., "my-bucket", "i-0abc123", "my-stack")'
        ),
      resource_type: z
        .string()
        .optional()
        .describe(
          'CloudTrail resource type (e.g., "AWS::S3::Bucket", "AWS::EC2::Instance")'
        ),
      username: z
        .string()
        .optional()
        .describe(
          'IAM username or assumed-role session name (e.g., "jane.smith", "deploy-role/session-123")'
        ),
      hours_back: z
        .number()
        .optional()
        .describe(
          "How many hours back to search (default: 24, max: 2160 = 90 days)"
        ),
      max_events: z
        .number()
        .optional()
        .describe("Maximum events to return (default: 50, max: 200)"),
    },
    async (args) => {
      const result = await cloudtrailLookupEvents(cloudtrail, args);
      return { content: [{ type: "text", text: result }] };
    }
  );

  server.tool(
    "cloudtrail_who_changed",
    "Timeline of all state-changing API calls against a specific resource. Filters out reads by default to show only mutations.",
    {
      resource: z
        .string()
        .describe(
          'Resource ARN, ID, or name (e.g., "sg-0abc123", "my-bucket", "arn:aws:iam::123:role/my-role")'
        ),
      resource_type: z
        .string()
        .optional()
        .describe(
          'CloudTrail resource type to disambiguate (e.g., "AWS::S3::Bucket")'
        ),
      hours_back: z
        .number()
        .optional()
        .describe(
          "How many hours back (default: 168 = 7 days, max: 2160 = 90 days)"
        ),
      include_reads: z
        .boolean()
        .optional()
        .describe(
          "Include read-only calls in addition to mutations (default: false)"
        ),
      max_events: z
        .number()
        .optional()
        .describe("Maximum events (default: 100, max: 200)"),
    },
    async (args) => {
      const result = await cloudtrailWhoChanged(cloudtrail, args);
      return { content: [{ type: "text", text: result }] };
    }
  );

  server.tool(
    "cloudtrail_user_activity",
    "All API actions by a user or role in a time window. Shows activity breakdown by service and a detailed timeline.",
    {
      principal: z
        .string()
        .describe(
          'IAM username, role name, or assumed-role session (e.g., "jane.smith", "deploy-role", "arn:aws:iam::123:role/ECSTaskRole")'
        ),
      hours_back: z
        .number()
        .optional()
        .describe("How many hours back (default: 24, max: 2160)"),
      event_name: z
        .string()
        .optional()
        .describe(
          "Filter to a specific event name (optional — returns all if omitted)"
        ),
      exclude_reads: z
        .boolean()
        .optional()
        .describe(
          "Exclude read-only calls to focus on mutations (default: false)"
        ),
      max_events: z
        .number()
        .optional()
        .describe("Maximum events (default: 100, max: 200)"),
    },
    async (args) => {
      const result = await cloudtrailUserActivity(cloudtrail, args);
      return { content: [{ type: "text", text: result }] };
    }
  );

  server.tool(
    "cloudtrail_resource_timeline",
    "Full state-change history for a resource by ARN. Shows only mutations in chronological order with actors and outcomes.",
    {
      resource_arn: z
        .string()
        .describe(
          "Resource ARN or name (e.g., arn:aws:s3:::my-bucket, sg-0abc123)"
        ),
      hours_back: z
        .number()
        .optional()
        .describe("How many hours back (default: 168 = 7 days, max: 2160)"),
      max_events: z
        .number()
        .optional()
        .describe("Maximum events (default: 100, max: 200)"),
    },
    async (args) => {
      const result = await cloudtrailResourceTimeline(cloudtrail, args);
      return { content: [{ type: "text", text: result }] };
    }
  );

  server.tool(
    "cloudtrail_unusual_activity",
    "Detect unusual and potentially suspicious API activity. Checks for IAM changes, security config modifications, console logins, and access denied events.",
    {
      hours_back: z
        .number()
        .optional()
        .describe("How many hours back to check (default: 24, max: 2160)"),
      max_events: z
        .number()
        .optional()
        .describe("Maximum events (default: 50, max: 200)"),
    },
    async (args) => {
      const result = await cloudtrailUnusualActivity(cloudtrail, args);
      return { content: [{ type: "text", text: result }] };
    }
  );

  server.tool(
    "cloudtrail_failed_auth",
    "Login failures, access denied events, and potential credential probing. Groups by principal with source IP tracking.",
    {
      hours_back: z
        .number()
        .optional()
        .describe("How many hours back (default: 24, max: 2160)"),
      max_events: z
        .number()
        .optional()
        .describe("Maximum events (default: 100, max: 200)"),
    },
    async (args) => {
      const result = await cloudtrailFailedAuth(cloudtrail, args);
      return { content: [{ type: "text", text: result }] };
    }
  );
}

module.exports = { CATEGORY, registerTools };
