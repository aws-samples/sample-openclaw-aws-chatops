// mcp-ops/tools/monitoring.js — CloudWatch metrics, alarms, logs (3 tools)
"use strict";

const CATEGORY = {
  name: "Monitoring",
  description:
    "Query CloudWatch metrics, alarms, and log streams. Retrieve time-series " +
    "metric data with configurable aggregation, list alarm states and thresholds, " +
    "and search CloudWatch Logs with filter patterns for troubleshooting.",
};

const { z } = require("zod");
const {
  GetMetricStatisticsCommand,
  DescribeAlarmsCommand,
} = require("@aws-sdk/client-cloudwatch");
const {
  FilterLogEventsCommand,
} = require("@aws-sdk/client-cloudwatch-logs");

// ─── Implementation functions ────────────────────────────────────────────────

const STAT_MAP = {
  average: "Average",
  sum: "Sum",
  minimum: "Minimum",
  maximum: "Maximum",
  samplecount: "SampleCount",
};

async function getMetrics(cloudwatch, args) {
  const { namespace, metric_name, dimensions, time_range, period, stat } = args;
  const now = new Date();
  const lookback = time_range || 3600;
  const start = new Date(now.getTime() - lookback * 1000);
  const aggregation = Math.max(period || 300, 60);

  const dimParams = (dimensions && typeof dimensions === "object" && !Array.isArray(dimensions))
    ? Object.entries(dimensions).map(([name, value]) => ({
        Name: name,
        Value: String(value),
      }))
    : [];

  const statKey = stat ? (STAT_MAP[stat.toLowerCase()] || stat) : "Average";

  const result = await cloudwatch.send(
    new GetMetricStatisticsCommand({
      Namespace: namespace,
      MetricName: metric_name,
      Dimensions: dimParams,
      StartTime: start,
      EndTime: now,
      Period: aggregation,
      Statistics: [statKey],
    })
  );

  const datapoints = (result.Datapoints || [])
    .sort((a, b) => a.Timestamp - b.Timestamp)
    .map((dp) => ({
      timestamp: dp.Timestamp,
      value: dp[statKey],
      unit: dp.Unit,
    }));

  return {
    namespace: namespace,
    metric: metric_name,
    datapoints: datapoints,
  };
}

async function getAlarms(cloudwatch, args) {
  const params = {};
  if (args.state) params.StateValue = args.state;
  if (args.prefix) params.AlarmNamePrefix = args.prefix;

  const result = await cloudwatch.send(new DescribeAlarmsCommand(params));
  const alarms = (result.MetricAlarms || []).map((a) => ({
    name: a.AlarmName,
    state: a.StateValue,
    reason: a.StateReason,
    metric: a.MetricName,
    namespace: a.Namespace,
    threshold: a.Threshold,
    updated: a.StateUpdatedTimestamp,
  }));
  return { count: alarms.length, alarms: alarms };
}

async function getLogEvents(cloudwatchlogs, args) {
  const { log_group, filter, limit } = args;
  const maxEvents = Math.min(limit || 50, 200);
  const now = new Date();
  const start = new Date(now.getTime() - 3600000); // last hour

  const result = await cloudwatchlogs.send(
    new FilterLogEventsCommand({
      logGroupName: log_group,
      startTime: start.getTime(),
      endTime: now.getTime(),
      filterPattern: filter || "",
      limit: maxEvents,
    })
  );

  const events = (result.events || []).map((e) => ({
    timestamp: new Date(e.timestamp).toISOString(),
    message: e.message.trim(),
    stream: e.logStreamName,
  }));
  return { log_group: log_group, count: events.length, events: events };
}

// ─── Tool Registration ───────────────────────────────────────────────────────

function registerTools(server, clients) {
  const { cloudwatch, cloudwatchlogs } = clients;

  server.tool(
    "get_metrics",
    "Get CloudWatch metrics for any AWS resource",
    {
      namespace: z.string().describe("CloudWatch namespace (e.g. AWS/EC2, AWS/ECS)"),
      metric_name: z.string().describe("Metric name (e.g. CPUUtilization)"),
      dimensions: z.record(z.string()).optional().describe('Metric dimensions as key-value pairs (e.g. {"ClusterName": "openclaw-dev"})'),
      time_range: z.number().optional().describe("How far back to query in seconds (default: 3600 = 1 hour)"),
      period: z.number().optional().describe("CloudWatch aggregation period in seconds (default: 300, minimum: 60)"),
      stat: z.string().optional().describe("Statistic: Average, Sum, Minimum, Maximum, SampleCount (default: Average)"),
    },
    async ({ namespace, metric_name, dimensions, time_range, period, stat }) => {
      const result = await getMetrics(cloudwatch, {
        namespace, metric_name, dimensions, time_range, period, stat,
      });
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  server.tool(
    "get_alarms",
    "List CloudWatch alarms and their current states",
    {
      state: z.string().optional().describe("Filter by state: OK, ALARM, INSUFFICIENT_DATA (optional)"),
      prefix: z.string().optional().describe("Filter by alarm name prefix (optional)"),
    },
    async ({ state, prefix }) => {
      const result = await getAlarms(cloudwatch, { state, prefix });
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  server.tool(
    "get_log_events",
    "Get recent CloudWatch log entries with optional filter",
    {
      log_group: z.string().describe("CloudWatch log group name"),
      filter: z.string().optional().describe('Filter pattern (e.g. "ERROR" or "{ $.level = \\"error\\" }")'),
      limit: z.number().optional().describe("Maximum events to return (default: 50, max: 200)"),
    },
    async ({ log_group, filter, limit }) => {
      const result = await getLogEvents(cloudwatchlogs, { log_group, filter, limit });
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }
  );
}

module.exports = { CATEGORY, registerTools };
