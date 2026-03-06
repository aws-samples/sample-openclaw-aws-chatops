// mcp-ops/tools/security.js — Security Hub, IAM Access Analyzer, GuardDuty (3 tools)
"use strict";

const CATEGORY = {
  name: "Security",
  description:
    "Surface security findings from AWS Security Hub, IAM Access Analyzer, and " +
    "GuardDuty. Query active findings filtered by severity, detect external " +
    "access grants via IAM analysis, and retrieve threat detection alerts.",
};

const { z } = require("zod");
const {
  GetFindingsCommand: SHGetFindingsCommand,
} = require("@aws-sdk/client-securityhub");
const {
  ListAnalyzersCommand,
  ListFindingsCommand: AAListFindingsCommand,
} = require("@aws-sdk/client-accessanalyzer");
const {
  ListDetectorsCommand,
  ListFindingsCommand: GDListFindingsCommand,
  GetFindingsCommand: GDGetFindingsCommand,
} = require("@aws-sdk/client-guardduty");

// ─── Implementation functions ────────────────────────────────────────────────

async function securityHubFindings(securityhub, args) {
  const { severity = ["CRITICAL", "HIGH"], max_results = 25 } = args;
  const resp = await securityhub.send(new SHGetFindingsCommand({
    Filters: {
      SeverityLabel: severity.map(s => ({ Value: s, Comparison: "EQUALS" })),
      WorkflowStatus: [{ Value: "NEW", Comparison: "EQUALS" }],
      RecordState: [{ Value: "ACTIVE", Comparison: "EQUALS" }]
    },
    MaxResults: Math.min(max_results, 100),
    SortCriteria: [{ Field: "SeverityLabel", SortOrder: "desc" }]
  }));
  return {
    count: resp.Findings.length,
    findings: resp.Findings.map(f => ({
      title: f.Title, severity: f.Severity?.Label,
      resource: f.Resources?.[0]?.Id, resourceType: f.Resources?.[0]?.Type,
      status: f.Workflow?.Status,
      remediation: f.Remediation?.Recommendation?.Text,
      remediationUrl: f.Remediation?.Recommendation?.Url,
      firstObserved: f.FirstObservedAt, generator: f.GeneratorId
    }))
  };
}

async function iamAccessAnalyzerFindings(accessanalyzer, args) {
  let arn = args.analyzer_arn;
  if (!arn) {
    const analyzers = await accessanalyzer.send(new ListAnalyzersCommand({ type: "ACCOUNT" }));
    if (!analyzers.analyzers?.length) return { count: 0, findings: [], error: "No IAM Access Analyzer found" };
    arn = analyzers.analyzers[0].arn;
  }
  const resp = await accessanalyzer.send(new AAListFindingsCommand({
    analyzerArn: arn, filter: { status: { eq: ["ACTIVE"] } }, maxResults: 50
  }));
  return {
    analyzerArn: arn, count: (resp.findings || []).length,
    findings: (resp.findings || []).map(f => ({
      id: f.id, resource: f.resource, resourceType: f.resourceType,
      principal: f.principal, action: f.action, condition: f.condition,
      status: f.status, createdAt: f.createdAt
    }))
  };
}

async function guarddutyFindings(guardduty, args) {
  const { max_results = 25 } = args;
  const detectors = await guardduty.send(new ListDetectorsCommand({}));
  if (!detectors.DetectorIds?.length) return { count: 0, findings: [], error: "No GuardDuty detector found" };
  const detectorId = detectors.DetectorIds[0];
  const findingIds = await guardduty.send(new GDListFindingsCommand({
    DetectorId: detectorId,
    SortCriteria: { AttributeName: "severity", OrderBy: "DESC" },
    MaxResults: Math.min(max_results, 50)
  }));
  if (!findingIds.FindingIds?.length) return { count: 0, findings: [] };
  const details = await guardduty.send(new GDGetFindingsCommand({
    DetectorId: detectorId, FindingIds: findingIds.FindingIds
  }));
  return {
    count: details.Findings.length,
    findings: details.Findings.map(f => ({
      type: f.Type, severity: f.Severity, title: f.Title,
      description: f.Description, resource: f.Resource,
      updatedAt: f.UpdatedAt, region: f.Region
    }))
  };
}

// ─── Tool Registration ───────────────────────────────────────────────────────

function registerTools(server, clients) {
  const { securityhub, accessanalyzer, guardduty } = clients;

  server.tool(
    "security_hub_findings",
    "Get active Security Hub findings filtered by severity",
    {
      severity: z.array(z.string()).optional().describe('Severity levels to include (default: ["CRITICAL", "HIGH"])'),
      max_results: z.number().optional().describe("Maximum findings to return (default: 25, max: 100)"),
    },
    async ({ severity, max_results }) => {
      const result = await securityHubFindings(securityhub, { severity, max_results });
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  server.tool(
    "iam_access_analyzer_findings",
    "Get IAM Access Analyzer findings for external access",
    {
      analyzer_arn: z.string().optional().describe("Analyzer ARN (optional — auto-discovers account analyzer if omitted)"),
    },
    async ({ analyzer_arn }) => {
      const result = await iamAccessAnalyzerFindings(accessanalyzer, { analyzer_arn });
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  server.tool(
    "guardduty_findings",
    "Get recent GuardDuty threat detection findings",
    {
      max_results: z.number().optional().describe("Maximum findings to return (default: 25, max: 50)"),
    },
    async ({ max_results }) => {
      const result = await guarddutyFindings(guardduty, { max_results });
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }
  );
}

module.exports = { CATEGORY, registerTools };
