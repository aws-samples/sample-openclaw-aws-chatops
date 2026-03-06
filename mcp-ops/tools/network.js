// mcp-ops/tools/network.js — VPC Network Diagnosis tools (7 tools)
"use strict";

const CATEGORY = {
  name: "Network Diagnostics",
  description:
    "Diagnose VPC network connectivity using Reachability Analyzer, security " +
    "group rule inspection, NACL auditing, and VPC Flow Logs queries. Identify " +
    "blocked paths, overly permissive rules, and traffic patterns.",
};

const { z } = require("zod");
const {
  CreateNetworkInsightsPathCommand,
  StartNetworkInsightsAnalysisCommand,
  DescribeNetworkInsightsAnalysesCommand,
  DeleteNetworkInsightsPathCommand,
  DeleteNetworkInsightsAnalysisCommand,
  DescribeSecurityGroupsCommand,
  DescribeSecurityGroupRulesCommand,
  DescribeNetworkInterfacesCommand,
  DescribeNetworkAclsCommand,
  DescribeSubnetsCommand,
} = require("@aws-sdk/client-ec2");
const {
  StartQueryCommand,
  GetQueryResultsCommand,
} = require("@aws-sdk/client-cloudwatch-logs");

// ─── Helpers ─────────────────────────────────────────────────────────────────

function formatSGRule(rule) {
  const proto = rule.IpProtocol === "-1" ? "ALL" : (rule.IpProtocol || "ALL").toUpperCase();
  const fromPort = rule.FromPort === -1 ? "ALL" : rule.FromPort;
  const toPort = rule.ToPort === -1 ? "ALL" : rule.ToPort;
  const portRange = fromPort === toPort ? String(fromPort) : `${fromPort}-${toPort}`;

  let source = "";
  if (rule.CidrIpv4) source = rule.CidrIpv4;
  else if (rule.CidrIpv6) source = rule.CidrIpv6;
  else if (rule.ReferencedGroupInfo) source = `sg: ${rule.ReferencedGroupInfo.GroupId}`;
  else if (rule.PrefixListId) source = `pl: ${rule.PrefixListId}`;

  return { proto, portRange, source, description: rule.Description || "" };
}

// ─── Implementation functions ────────────────────────────────────────────────

async function reachabilityAnalyzePath(ec2, args) {
  const { source, destination, destination_port, protocol } = args;

  try {
    const pathParams = {
      Source: source,
      Destination: destination,
      Protocol: protocol || "tcp",
    };
    if (destination_port) pathParams.DestinationPort = destination_port;

    const pathResp = await ec2.send(new CreateNetworkInsightsPathCommand(pathParams));
    const pathId = pathResp.NetworkInsightsPath.NetworkInsightsPathId;

    const analysisResp = await ec2.send(
      new StartNetworkInsightsAnalysisCommand({
        NetworkInsightsPathId: pathId,
      })
    );
    const analysisId = analysisResp.NetworkInsightsAnalysis.NetworkInsightsAnalysisId;

    return {
      path_id: pathId,
      analysis_id: analysisId,
      source,
      destination,
      destination_port: destination_port || null,
      protocol: pathParams.Protocol,
      status: "running",
      message:
        "Analysis started. Call reachability_get_result with analysis_id to poll for results. Path will be auto-deleted after retrieval.",
    };
  } catch (err) {
    return {
      error: err.message,
      source,
      destination,
    };
  }
}

async function reachabilityGetResult(ec2, args) {
  const { analysis_id, path_id } = args;

  try {
    const resp = await ec2.send(
      new DescribeNetworkInsightsAnalysesCommand({
        NetworkInsightsAnalysisIds: [analysis_id],
      })
    );

    const analyses = resp.NetworkInsightsAnalyses || [];
    if (analyses.length === 0) {
      return { error: "Analysis not found", analysis_id };
    }

    const analysis = analyses[0];
    const status = analysis.Status;

    if (status === "running") {
      return {
        analysis_id,
        status: "running",
        message: "Analysis still in progress. Re-call in 5-10 seconds.",
      };
    }

    // Terminal status — build result
    const result = {
      analysis_id,
      status: status === "succeeded" ? "succeeded" : status,
      network_path_found: analysis.NetworkPathFound || false,
      verdict: analysis.NetworkPathFound ? "REACHABLE" : "NOT_REACHABLE",
    };

    // Forward path components
    if (analysis.ForwardPathComponents) {
      result.forward_path_components = analysis.ForwardPathComponents.map(
        (c, i) => ({
          sequence_number: c.SequenceNumber || i + 1,
          component_type: c.Component?.Id ? c.Component.Id.split("-")[0] : "unknown",
          component_id: c.Component?.Id || "",
          subnet_id: c.Subnet?.Id || "",
          vpc_id: c.Vpc?.Id || "",
        })
      );
    }

    // Explanations for blocked paths
    if (analysis.Explanations && analysis.Explanations.length > 0) {
      result.explanations = analysis.Explanations.map((e) => {
        const parts = [];
        if (e.ExplanationCode) parts.push(`[${e.ExplanationCode}]`);
        if (e.SecurityGroup) parts.push(`SG: ${e.SecurityGroup.Id}`);
        if (e.Subnet) parts.push(`Subnet: ${e.Subnet.Id}`);
        if (e.RouteTable) parts.push(`RT: ${e.RouteTable.Id}`);
        if (e.NetworkInterface) parts.push(`ENI: ${e.NetworkInterface.Id}`);
        if (e.Port) parts.push(`Port: ${e.Port}`);
        if (e.Direction) parts.push(`Direction: ${e.Direction}`);
        return parts.join(" | ");
      });

      // Extract blocking component from first explanation
      const firstExpl = analysis.Explanations[0];
      if (firstExpl.SecurityGroup) {
        result.blocking_component = {
          type: "security-group",
          id: firstExpl.SecurityGroup.Id,
        };
      } else if (firstExpl.NetworkAcl) {
        result.blocking_component = {
          type: "network-acl",
          id: firstExpl.NetworkAcl.Id,
        };
      } else if (firstExpl.RouteTable) {
        result.blocking_component = {
          type: "route-table",
          id: firstExpl.RouteTable.Id,
        };
      }
    }

    // Cleanup path if provided
    if (path_id) {
      try {
        await ec2.send(
          new DeleteNetworkInsightsAnalysisCommand({
            NetworkInsightsAnalysisId: analysis_id,
          })
        );
        await ec2.send(
          new DeleteNetworkInsightsPathCommand({
            NetworkInsightsPathId: path_id,
          })
        );
        result.cleanup = "path_deleted";
      } catch (cleanupErr) {
        result.cleanup = `failed: ${cleanupErr.message}`;
      }
    } else {
      result.cleanup = "skipped (no path_id provided)";
    }

    return result;
  } catch (err) {
    return { error: err.message, analysis_id };
  }
}

async function sgDescribeRulesForResource(ec2, args) {
  const { resource_id, direction = "both" } = args;

  // Resolve resource to ENIs
  let eniFilters = [];
  if (resource_id.startsWith("eni-")) {
    eniFilters = [{ Name: "network-interface-id", Values: [resource_id] }];
  } else if (resource_id.startsWith("i-")) {
    eniFilters = [{ Name: "attachment.instance-id", Values: [resource_id] }];
  } else {
    // Try as private IP
    eniFilters = [{ Name: "addresses.private-ip-address", Values: [resource_id] }];
  }

  const eniResp = await ec2.send(
    new DescribeNetworkInterfacesCommand({ Filters: eniFilters })
  );
  const enis = eniResp.NetworkInterfaces || [];

  if (enis.length === 0) {
    return `No network interfaces found for resource ${resource_id}. Verify the resource ID is correct and the resource exists.`;
  }

  // Collect all unique SG IDs
  const sgIds = new Set();
  for (const eni of enis) {
    for (const group of eni.Groups || []) {
      sgIds.add(group.GroupId);
    }
  }

  if (sgIds.size === 0) {
    return `Resource ${resource_id} has no security groups attached.`;
  }

  // Get SG rules
  const sgResp = await ec2.send(
    new DescribeSecurityGroupRulesCommand({
      Filters: [{ Name: "group-id", Values: [...sgIds] }],
    })
  );
  const rules = sgResp.SecurityGroupRules || [];

  // Group by SG and direction
  const grouped = {};
  for (const rule of rules) {
    const sgId = rule.GroupId;
    if (!grouped[sgId]) grouped[sgId] = { inbound: [], outbound: [] };
    const dir = rule.IsEgress ? "outbound" : "inbound";
    grouped[sgId][dir].push(formatSGRule(rule));
  }

  let output = `Security Group Rules for ${resource_id}\n`;
  output += `ENIs found: ${enis.map((e) => e.NetworkInterfaceId).join(", ")}\n`;
  output += `Security Groups: ${[...sgIds].join(", ")}\n\n`;

  for (const [sgId, dirs] of Object.entries(grouped)) {
    output += `${sgId}\n`;
    if (direction === "both" || direction === "inbound") {
      output += "  INBOUND RULES\n";
      output += "  PROTO  | PORT       | SOURCE                    | DESCRIPTION\n";
      output += "  -------|------------|---------------------------|------------\n";
      for (const r of dirs.inbound) {
        output += `  ${r.proto.padEnd(6)}| ${r.portRange.padEnd(11)}| ${r.source.padEnd(26)}| ${r.description}\n`;
      }
      if (dirs.inbound.length === 0) output += "  (none)\n";
    }
    if (direction === "both" || direction === "outbound") {
      output += "  OUTBOUND RULES\n";
      output += "  PROTO  | PORT       | DESTINATION               | DESCRIPTION\n";
      output += "  -------|------------|---------------------------|------------\n";
      for (const r of dirs.outbound) {
        output += `  ${r.proto.padEnd(6)}| ${r.portRange.padEnd(11)}| ${r.source.padEnd(26)}| ${r.description}\n`;
      }
      if (dirs.outbound.length === 0) output += "  (none)\n";
    }
    output += "\n";
  }

  return output;
}

async function sgCheckConnectivity(ec2, args) {
  const { source_sg, destination_sg, port, protocol = "tcp" } = args;

  // Get rules for both SGs
  const sgResp = await ec2.send(
    new DescribeSecurityGroupRulesCommand({
      Filters: [
        { Name: "group-id", Values: [source_sg, destination_sg] },
      ],
    })
  );
  const allRules = sgResp.SecurityGroupRules || [];

  // Check outbound from source
  const sourceOutbound = allRules.filter(
    (r) => r.GroupId === source_sg && r.IsEgress
  );
  let outboundAllowed = false;
  let outboundMatchRule = null;
  for (const rule of sourceOutbound) {
    const protoMatch =
      rule.IpProtocol === "-1" || rule.IpProtocol === protocol;
    const portMatch =
      rule.FromPort === -1 ||
      (rule.FromPort <= port && rule.ToPort >= port);
    const destMatch =
      rule.CidrIpv4 === "0.0.0.0/0" ||
      (rule.ReferencedGroupInfo &&
        rule.ReferencedGroupInfo.GroupId === destination_sg);
    if (protoMatch && portMatch && destMatch) {
      outboundAllowed = true;
      outboundMatchRule = formatSGRule(rule);
      break;
    }
  }

  // Check inbound to destination
  const destInbound = allRules.filter(
    (r) => r.GroupId === destination_sg && !r.IsEgress
  );
  let inboundAllowed = false;
  let inboundMatchRule = null;
  for (const rule of destInbound) {
    const protoMatch =
      rule.IpProtocol === "-1" || rule.IpProtocol === protocol;
    const portMatch =
      rule.FromPort === -1 ||
      (rule.FromPort <= port && rule.ToPort >= port);
    const srcMatch =
      rule.CidrIpv4 === "0.0.0.0/0" ||
      (rule.ReferencedGroupInfo &&
        rule.ReferencedGroupInfo.GroupId === source_sg);
    if (protoMatch && portMatch && srcMatch) {
      inboundAllowed = true;
      inboundMatchRule = formatSGRule(rule);
      break;
    }
  }

  const allowed = outboundAllowed && inboundAllowed;

  let output = `SG Connectivity Check: ${source_sg} → ${destination_sg}:${port}/${protocol}\n\n`;
  output += `VERDICT: ${allowed ? "ALLOWED" : "BLOCKED"}\n\n`;
  output += `Outbound from ${source_sg}: ${outboundAllowed ? "PASS" : "FAIL"}\n`;
  if (outboundMatchRule) {
    output += `  Matching rule: ${outboundMatchRule.proto} ${outboundMatchRule.portRange} → ${outboundMatchRule.source}\n`;
  } else {
    output += `  No outbound rule allows ${protocol}:${port} to ${destination_sg}\n`;
  }
  output += `Inbound to ${destination_sg}: ${inboundAllowed ? "PASS" : "FAIL"}\n`;
  if (inboundMatchRule) {
    output += `  Matching rule: ${inboundMatchRule.proto} ${inboundMatchRule.portRange} ← ${inboundMatchRule.source}\n`;
  } else {
    output += `  No inbound rule allows ${protocol}:${port} from ${source_sg}\n`;
  }

  if (!allowed) {
    output += "\nREMEDIATION:\n";
    if (!outboundAllowed) {
      output += `  Add outbound rule to ${source_sg}: ${protocol} port ${port} → ${destination_sg}\n`;
    }
    if (!inboundAllowed) {
      output += `  Add inbound rule to ${destination_sg}: ${protocol} port ${port} ← ${source_sg}\n`;
    }
  }

  return output;
}

async function sgFindOverlyPermissive(ec2, args) {
  const { sensitive_ports = [22, 3389, 3306, 5432, 1433, 6379, 27017, 9200] } = args;

  const sgResp = await ec2.send(new DescribeSecurityGroupsCommand({}));
  const sgs = sgResp.SecurityGroups || [];

  const findings = [];
  for (const sg of sgs) {
    for (const rule of sg.IpPermissions || []) {
      const fromPort = rule.FromPort || 0;
      const toPort = rule.ToPort || 65535;
      const proto = rule.IpProtocol;

      for (const range of rule.IpRanges || []) {
        if (range.CidrIp === "0.0.0.0/0") {
          // Check if it covers any sensitive port
          const exposedPorts =
            proto === "-1"
              ? sensitive_ports
              : sensitive_ports.filter((p) => p >= fromPort && p <= toPort);

          if (exposedPorts.length > 0 || proto === "-1") {
            findings.push({
              sg_id: sg.GroupId,
              sg_name: sg.GroupName,
              vpc_id: sg.VpcId,
              proto: proto === "-1" ? "ALL" : proto,
              port_range:
                proto === "-1"
                  ? "ALL"
                  : fromPort === toPort
                    ? String(fromPort)
                    : `${fromPort}-${toPort}`,
              source: "0.0.0.0/0",
              exposed_sensitive_ports: exposedPorts,
              description: range.Description || "",
            });
          }
        }
      }
      for (const range of rule.Ipv6Ranges || []) {
        if (range.CidrIpv6 === "::/0") {
          const exposedPorts =
            proto === "-1"
              ? sensitive_ports
              : sensitive_ports.filter((p) => p >= fromPort && p <= toPort);

          if (exposedPorts.length > 0 || proto === "-1") {
            findings.push({
              sg_id: sg.GroupId,
              sg_name: sg.GroupName,
              vpc_id: sg.VpcId,
              proto: proto === "-1" ? "ALL" : proto,
              port_range: proto === "-1" ? "ALL" : fromPort === toPort ? String(fromPort) : `${fromPort}-${toPort}`,
              source: "::/0",
              exposed_sensitive_ports: exposedPorts,
              description: range.Description || "",
            });
          }
        }
      }
    }
  }

  let output = `Overly Permissive Security Groups Report\n`;
  output += `Sensitive ports checked: ${sensitive_ports.join(", ")}\n`;
  output += `Total SGs scanned: ${sgs.length}\n`;
  output += `Findings: ${findings.length}\n\n`;

  if (findings.length === 0) {
    output += "No security groups expose sensitive ports to 0.0.0.0/0 or ::/0.\n";
    return output;
  }

  output += "SG ID          | SG NAME                    | PROTO | PORT RANGE | SOURCE    | EXPOSED PORTS\n";
  output += "---------------|----------------------------|-------|------------|-----------|-------------\n";
  for (const f of findings) {
    output += `${f.sg_id.padEnd(15)}| ${f.sg_name.padEnd(27)}| ${f.proto.padEnd(6)}| ${f.port_range.padEnd(11)}| ${f.source.padEnd(10)}| ${f.exposed_sensitive_ports.join(", ")}\n`;
  }

  return output;
}

async function vpcQueryFlowLogs(ec2, cloudwatchlogs, args) {
  const {
    log_group_name,
    query,
    hours_back = 1,
    max_results = 100,
  } = args;

  const endTime = Math.floor(Date.now() / 1000);
  const startTime = endTime - hours_back * 3600;

  const startResp = await cloudwatchlogs.send(
    new StartQueryCommand({
      logGroupName: log_group_name,
      startTime,
      endTime,
      queryString: query,
      limit: Math.min(max_results, 1000),
    })
  );

  const queryId = startResp.queryId;

  // Poll for results (max 30 seconds)
  let attempts = 0;
  while (attempts < 15) {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    attempts++;

    const resultResp = await cloudwatchlogs.send(
      new GetQueryResultsCommand({ queryId })
    );

    if (resultResp.status === "Complete" || resultResp.status === "Cancelled" || resultResp.status === "Failed") {
      if (resultResp.status !== "Complete") {
        return `Flow Logs query ${resultResp.status}. Query ID: ${queryId}`;
      }

      const results = resultResp.results || [];
      let output = `VPC Flow Logs Query Results\n`;
      output += `Log Group: ${log_group_name}\n`;
      output += `Time Range: last ${hours_back} hour(s)\n`;
      output += `Results: ${results.length}${results.length >= max_results ? " (limit reached)" : ""}\n\n`;

      if (results.length === 0) {
        output += "No matching records found.\n";
        return output;
      }

      // Format as table
      const headers = results[0].map((f) => f.field);
      output += headers.map((h) => h.padEnd(20)).join("| ") + "\n";
      output += headers.map(() => "-".repeat(20)).join("|-") + "\n";
      for (const row of results.slice(0, max_results)) {
        output += row.map((f) => (f.value || "").padEnd(20)).join("| ") + "\n";
      }

      return output;
    }
  }

  return `Flow Logs query still running after 30 seconds. Query ID: ${queryId}. The query may be complex or the time range too large.`;
}

async function naclDescribeForSubnet(ec2, args) {
  const { resource_id } = args;

  // Resolve to subnet ID
  let subnetId = resource_id;
  if (resource_id.startsWith("eni-")) {
    const eniResp = await ec2.send(
      new DescribeNetworkInterfacesCommand({
        NetworkInterfaceIds: [resource_id],
      })
    );
    const eni = (eniResp.NetworkInterfaces || [])[0];
    if (!eni) return `ENI ${resource_id} not found.`;
    subnetId = eni.SubnetId;
  } else if (resource_id.startsWith("i-")) {
    // Get instance ENI to find subnet
    const eniResp = await ec2.send(
      new DescribeNetworkInterfacesCommand({
        Filters: [{ Name: "attachment.instance-id", Values: [resource_id] }],
      })
    );
    const eni = (eniResp.NetworkInterfaces || [])[0];
    if (!eni) return `No ENI found for instance ${resource_id}.`;
    subnetId = eni.SubnetId;
  }

  // Get NACL for the subnet
  const naclResp = await ec2.send(
    new DescribeNetworkAclsCommand({
      Filters: [{ Name: "association.subnet-id", Values: [subnetId] }],
    })
  );
  const nacls = naclResp.NetworkAcls || [];

  if (nacls.length === 0) {
    return `No NACL found for subnet ${subnetId}.`;
  }

  const nacl = nacls[0];
  const entries = nacl.Entries || [];

  const inbound = entries
    .filter((e) => !e.Egress)
    .sort((a, b) => a.RuleNumber - b.RuleNumber);
  const outbound = entries
    .filter((e) => e.Egress)
    .sort((a, b) => a.RuleNumber - b.RuleNumber);

  let output = `NACL Rules for ${resource_id} (Subnet: ${subnetId})\n`;
  output += `NACL ID: ${nacl.NetworkAclId}\n`;
  output += `VPC: ${nacl.VpcId}\n\n`;

  output += "INBOUND RULES\n";
  output += "RULE # | ACTION | PROTO  | PORT RANGE  | SOURCE           | NOTES\n";
  output += "-------|--------|--------|-------------|------------------|------\n";
  for (const e of inbound) {
    const proto = e.Protocol === "-1" ? "ALL" : e.Protocol === "6" ? "TCP" : e.Protocol === "17" ? "UDP" : e.Protocol;
    const portRange =
      e.Protocol === "-1"
        ? "ALL"
        : e.PortRange
          ? e.PortRange.From === e.PortRange.To
            ? String(e.PortRange.From)
            : `${e.PortRange.From}-${e.PortRange.To}`
          : "ALL";
    const source = e.CidrBlock || e.Ipv6CidrBlock || "";
    const action = e.RuleAction.toUpperCase();
    const ruleNum = e.RuleNumber === 32767 ? "*" : String(e.RuleNumber);
    output += `${ruleNum.padEnd(7)}| ${action.padEnd(7)}| ${proto.padEnd(7)}| ${portRange.padEnd(12)}| ${source.padEnd(17)}|\n`;
  }

  output += "\nOUTBOUND RULES\n";
  output += "RULE # | ACTION | PROTO  | PORT RANGE  | DESTINATION      | NOTES\n";
  output += "-------|--------|--------|-------------|------------------|------\n";
  for (const e of outbound) {
    const proto = e.Protocol === "-1" ? "ALL" : e.Protocol === "6" ? "TCP" : e.Protocol === "17" ? "UDP" : e.Protocol;
    const portRange =
      e.Protocol === "-1"
        ? "ALL"
        : e.PortRange
          ? e.PortRange.From === e.PortRange.To
            ? String(e.PortRange.From)
            : `${e.PortRange.From}-${e.PortRange.To}`
          : "ALL";
    const dest = e.CidrBlock || e.Ipv6CidrBlock || "";
    const action = e.RuleAction.toUpperCase();
    const ruleNum = e.RuleNumber === 32767 ? "*" : String(e.RuleNumber);
    output += `${ruleNum.padEnd(7)}| ${action.padEnd(7)}| ${proto.padEnd(7)}| ${portRange.padEnd(12)}| ${dest.padEnd(17)}|\n`;
  }

  return output;
}

// ─── Tool Registration ───────────────────────────────────────────────────────

function registerTools(server, clients) {
  const { ec2, cloudwatchlogs } = clients;

  server.tool(
    "reachability_analyze_path",
    "Start VPC Reachability Analyzer analysis between two resources. Returns path_id and analysis_id for polling.",
    {
      source: z
        .string()
        .describe(
          "Source resource ID: ENI (eni-xxx), instance (i-xxx), VPC endpoint, transit gateway, ALB, or NLB ARN"
        ),
      destination: z
        .string()
        .describe("Destination resource ID (same types as source)"),
      destination_port: z
        .number()
        .int()
        .min(1)
        .max(65535)
        .optional()
        .describe("Destination port to test (required for TCP/UDP)"),
      protocol: z
        .enum(["tcp", "udp"])
        .optional()
        .describe('Protocol (defaults to "tcp" if destination_port is provided)'),
    },
    async (args) => {
      const result = await reachabilityAnalyzePath(ec2, args);
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  server.tool(
    "reachability_get_result",
    "Get results of a previously started Reachability Analyzer analysis. Auto-cleans up path on terminal status.",
    {
      analysis_id: z
        .string()
        .describe("Analysis ID returned by reachability_analyze_path (nia-xxx)"),
      path_id: z
        .string()
        .optional()
        .describe(
          "Path ID for cleanup after terminal status. If omitted, cleanup is skipped."
        ),
    },
    async (args) => {
      const result = await reachabilityGetResult(ec2, args);
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  server.tool(
    "sg_describe_rules_for_resource",
    "Get all security group rules for an ENI, EC2 instance, or IP address. Resolves the resource to its ENIs and shows all attached SG rules.",
    {
      resource_id: z
        .string()
        .describe(
          "ENI ID (eni-xxx), EC2 instance ID (i-xxx), or private IP address"
        ),
      direction: z
        .enum(["inbound", "outbound", "both"])
        .optional()
        .describe('Which rules to return (default: "both")'),
    },
    async (args) => {
      const result = await sgDescribeRulesForResource(ec2, args);
      return { content: [{ type: "text", text: result }] };
    }
  );

  server.tool(
    "sg_check_connectivity",
    "Check if source SG can reach destination SG on a given port. Inspects outbound rules of source and inbound rules of destination.",
    {
      source_sg: z.string().describe("Source security group ID (sg-xxx)"),
      destination_sg: z
        .string()
        .describe("Destination security group ID (sg-xxx)"),
      port: z.number().int().min(1).max(65535).describe("Port number to check"),
      protocol: z
        .enum(["tcp", "udp"])
        .optional()
        .describe('Protocol (default: "tcp")'),
    },
    async (args) => {
      const result = await sgCheckConnectivity(ec2, args);
      return { content: [{ type: "text", text: result }] };
    }
  );

  server.tool(
    "sg_find_overly_permissive",
    "Find security groups with 0.0.0.0/0 or ::/0 on sensitive ports (SSH, RDP, databases, etc).",
    {
      sensitive_ports: z
        .array(z.number().int())
        .optional()
        .describe(
          "Ports to check (default: [22, 3389, 3306, 5432, 1433, 6379, 27017, 9200])"
        ),
    },
    async (args) => {
      const result = await sgFindOverlyPermissive(ec2, args);
      return { content: [{ type: "text", text: result }] };
    }
  );

  server.tool(
    "vpc_query_flow_logs",
    "Query VPC Flow Logs via CloudWatch Logs Insights. Provide a CW Insights query string.",
    {
      log_group_name: z
        .string()
        .describe("CloudWatch log group name for VPC Flow Logs"),
      query: z
        .string()
        .describe(
          'CloudWatch Logs Insights query. Example: "fields @timestamp, srcAddr, dstAddr, dstPort, action | filter action = \'REJECT\' | sort @timestamp desc | limit 50"'
        ),
      hours_back: z
        .number()
        .optional()
        .describe("How many hours back to query (default: 1, max: 168)"),
      max_results: z
        .number()
        .optional()
        .describe("Maximum results to return (default: 100, max: 1000)"),
    },
    async (args) => {
      const result = await vpcQueryFlowLogs(ec2, cloudwatchlogs, args);
      return { content: [{ type: "text", text: result }] };
    }
  );

  server.tool(
    "nacl_describe_for_subnet",
    "Get NACL rules for a subnet, ENI, or instance. Resolves the resource to its subnet and returns all NACL entries.",
    {
      resource_id: z
        .string()
        .describe(
          "Subnet ID (subnet-xxx), ENI ID (eni-xxx), or EC2 instance ID (i-xxx)"
        ),
    },
    async (args) => {
      const result = await naclDescribeForSubnet(ec2, args);
      return { content: [{ type: "text", text: result }] };
    }
  );
}

module.exports = { CATEGORY, registerTools };
