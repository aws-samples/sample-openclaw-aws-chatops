// mcp-ops/tools/cost.js — Cost Explorer, Compute Optimizer, unused resources (4 tools)
"use strict";

const CATEGORY = {
  name: "Cost & Optimization",
  description:
    "Analyze AWS spending, forecast future costs, and identify optimization " +
    "opportunities. Get cost breakdowns by service, monthly spending forecasts, " +
    "Compute Optimizer right-sizing recommendations, and detect unused resources " +
    "(unattached EBS volumes, unused Elastic IPs, stopped EC2 instances).",
};

const { z } = require("zod");
const {
  GetCostAndUsageCommand,
  GetCostForecastCommand,
} = require("@aws-sdk/client-cost-explorer");
const {
  GetRecommendationSummariesCommand,
} = require("@aws-sdk/client-compute-optimizer");
const {
  DescribeVolumesCommand,
  DescribeAddressesCommand,
  DescribeInstancesCommand,
} = require("@aws-sdk/client-ec2");

// ─── Helpers ─────────────────────────────────────────────────────────────────

function formatDate(d) {
  return d.toISOString().split("T")[0];
}

// ─── Implementation functions ────────────────────────────────────────────────

async function getCostReport(costexplorer, args) {
  const now = new Date();
  const startDate = args.start_date || formatDate(new Date(now.getFullYear(), now.getMonth(), 1));
  const endDate = args.end_date || formatDate(now);

  const result = await costexplorer.send(
    new GetCostAndUsageCommand({
      TimePeriod: { Start: startDate, End: endDate },
      Granularity: "MONTHLY",
      Metrics: ["UnblendedCost"],
      GroupBy: [{ Type: "DIMENSION", Key: "SERVICE" }],
    })
  );

  const breakdown = [];
  let total = 0;
  for (const period of result.ResultsByTime || []) {
    for (const group of period.Groups || []) {
      const cost = parseFloat(group.Metrics.UnblendedCost.Amount);
      if (cost > 0.01) {
        breakdown.push({
          service: group.Keys[0],
          cost: cost.toFixed(2),
        });
        total += cost;
      }
    }
  }
  breakdown.sort((a, b) => parseFloat(b.cost) - parseFloat(a.cost));

  return {
    period: startDate + " to " + endDate,
    total: "$" + total.toFixed(2),
    breakdown: breakdown.map((b) => ({
      service: b.service,
      cost: "$" + b.cost,
    })),
  };
}

async function costForecast(costexplorer, args) {
  const { months_ahead = 3 } = args;
  const start = new Date();
  const end = new Date();
  end.setMonth(end.getMonth() + months_ahead);
  const resp = await costexplorer.send(new GetCostForecastCommand({
    TimePeriod: { Start: formatDate(start), End: formatDate(end) },
    Metric: "UNBLENDED_COST", Granularity: "MONTHLY"
  }));
  return {
    total: resp.Total ? { amount: resp.Total.Amount, unit: resp.Total.Unit } : null,
    forecastByMonth: (resp.ForecastResultsByTime || []).map(f => ({
      period: f.TimePeriod.Start + " to " + f.TimePeriod.End,
      mean: parseFloat(f.MeanValue).toFixed(2),
      low: parseFloat(f.PredictionIntervalLowerBound).toFixed(2),
      high: parseFloat(f.PredictionIntervalUpperBound).toFixed(2)
    }))
  };
}

async function computeOptimizerRecommendations(computeoptimizer) {
  const resp = await computeoptimizer.send(new GetRecommendationSummariesCommand({}));
  return {
    summaries: (resp.RecommendationSummaries || []).map(s => ({
      resourceType: s.RecommendationResourceType,
      savings: s.SavingsOpportunity ? {
        percentage: s.SavingsOpportunity.SavingsOpportunityPercentage,
        monthlySavings: s.SavingsOpportunity.EstimatedMonthlySavings
      } : null,
      findings: s.Summaries?.map(f => ({
        name: f.Name, value: f.Value
      }))
    }))
  };
}

async function unusedResources(ec2) {
  const [volumes, eips, instances] = await Promise.all([
    ec2.send(new DescribeVolumesCommand({ Filters: [{ Name: "status", Values: ["available"] }] })),
    ec2.send(new DescribeAddressesCommand({})),
    ec2.send(new DescribeInstancesCommand({ Filters: [{ Name: "instance-state-name", Values: ["stopped"] }] }))
  ]);
  return {
    unattachedVolumes: (volumes.Volumes || []).map(v => ({
      volumeId: v.VolumeId, size: v.Size + " GiB", type: v.VolumeType, created: v.CreateTime
    })),
    unusedEIPs: (eips.Addresses || []).filter(a => !a.InstanceId).map(a => ({
      allocationId: a.AllocationId, publicIp: a.PublicIp
    })),
    stoppedInstances: (instances.Reservations || []).flatMap(r =>
      (r.Instances || []).map(i => ({
        instanceId: i.InstanceId, type: i.InstanceType,
        name: (i.Tags || []).find(t => t.Key === "Name")?.Value || "",
        stoppedSince: i.StateTransitionReason
      }))
    )
  };
}

// ─── Tool Registration ───────────────────────────────────────────────────────

function registerTools(server, clients) {
  const { costexplorer, computeoptimizer, ec2 } = clients;

  server.tool(
    "get_cost_report",
    "Get AWS cost breakdown by service for a time period",
    {
      start_date: z.string().optional().describe("Start date YYYY-MM-DD (default: first of current month)"),
      end_date: z.string().optional().describe("End date YYYY-MM-DD (default: today)"),
    },
    async ({ start_date, end_date }) => {
      const result = await getCostReport(costexplorer, { start_date, end_date });
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  server.tool(
    "cost_forecast",
    "Get AWS spending forecast for upcoming months",
    {
      months_ahead: z.number().optional().describe("Number of months to forecast (default: 3)"),
    },
    async ({ months_ahead }) => {
      const result = await costForecast(costexplorer, { months_ahead });
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  server.tool(
    "compute_optimizer_recommendations",
    "Get Compute Optimizer right-sizing recommendations for EC2, Lambda, EBS, and ECS",
    {},
    async () => {
      const result = await computeOptimizerRecommendations(computeoptimizer);
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  server.tool(
    "unused_resources",
    "Find unused AWS resources: unattached EBS volumes, unused Elastic IPs, stopped EC2 instances",
    {},
    async () => {
      const result = await unusedResources(ec2);
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }
  );
}

module.exports = { CATEGORY, registerTools };
