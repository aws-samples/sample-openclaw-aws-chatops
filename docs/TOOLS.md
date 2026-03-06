# OpenClaw MCP Tool Reference

90 tools across 3 MCP servers. All write operations require explicit `confirm: true`.

## MCP-Ops: AWS Operations Tools (71 tools)

| Category | Count | Scope |
|----------|-------|-------|
| Compute | 10 | EC2, ECS, Lambda, OpenSearch, ALB, Auto Scaling, EKS |
| Monitoring | 3 | CloudWatch metrics, alarms, logs |
| Cost | 4 | Cost Explorer, forecasting, Compute Optimizer, unused resources |
| Storage | 6 | S3, RDS, SQS, SNS |
| SSM | 8 | Run Command, Automation, document discovery |
| Network | 7 | Reachability Analyzer, Security Groups, VPC Flow Logs, NACLs |
| Security | 3 | Security Hub, IAM Access Analyzer, GuardDuty |
| Audit | 6 | CloudTrail event lookup, user activity, unusual activity, failed auth |
| CloudFormation | 1 | Stack listing with status and outputs |
| Tagging | 7 | Tag search, compliance, enforcement, bulk tag/untag |
| Well-Architected | 16 | Workload management, reviews, questions, milestones, lenses |

### Compute (10 tools)

| Tool | Description |
|------|-------------|
| `describe_instances` | List EC2 instances with state, type, name, and tags |
| `describe_services` | List ECS services with task counts and status |
| `list_functions` | List Lambda functions with runtime, memory, and last modified |
| `describe_function` | Get details of a single Lambda function |
| `describe_domains` | Get OpenSearch domain health and configuration |
| `describe_load_balancers` | List Application Load Balancers with DNS name, state, and type |
| `describe_target_health` | Get target health status for a target group |
| `describe_auto_scaling_groups` | List Auto Scaling groups with desired, min, and max capacity |
| `list_clusters` | List EKS clusters |
| `describe_cluster` | Get details of an EKS cluster |

### Monitoring (3 tools)

| Tool | Description |
|------|-------------|
| `get_metrics` | Get CloudWatch metrics for any AWS resource |
| `get_alarms` | List CloudWatch alarms and their current states |
| `get_log_events` | Get recent CloudWatch log entries with optional filter |

### Cost (4 tools)

| Tool | Description |
|------|-------------|
| `get_cost_report` | Get AWS cost breakdown by service for a time period |
| `cost_forecast` | Get AWS spending forecast for upcoming months |
| `compute_optimizer_recommendations` | Get Compute Optimizer right-sizing recommendations for EC2, Lambda, EBS, and ECS |
| `unused_resources` | Find unused AWS resources: unattached EBS volumes, unused Elastic IPs, stopped EC2 instances |

### Storage (6 tools)

| Tool | Description |
|------|-------------|
| `list_buckets` | List S3 buckets with creation date |
| `list_objects` | List objects in an S3 bucket |
| `describe_db_instances` | List RDS database instances with engine, status, and size |
| `list_queues` | List SQS queues |
| `get_queue_attributes` | Get SQS queue attributes including message count and age |
| `publish_notification` | Send an SNS notification to a topic |

### SSM (8 tools)

| Tool | Description |
|------|-------------|
| `list_commands` | List recent SSM Run Command history |
| `get_command_invocation` | Get SSM command invocation result for an instance |
| `ssm_list_documents` | List SSM documents (Automation, Command, Policy) — discover available runbooks |
| `ssm_describe_document` | Get parameter schema and description for an SSM document |
| `ssm_get_command_output` | Get stdout/stderr for a Run Command invocation |
| `ssm_start_automation` | Start an SSM Automation runbook (requires `confirm: true`) |
| `ssm_get_automation_status` | Get status and step details for an SSM Automation execution |
| `ssm_cancel_automation` | Cancel a running SSM Automation execution (requires `confirm: true`) |

### Network (7 tools)

| Tool | Description |
|------|-------------|
| `reachability_analyze_path` | Start VPC Reachability Analyzer analysis between two resources |
| `reachability_get_result` | Get results of a previously started Reachability Analyzer analysis |
| `sg_describe_rules_for_resource` | Get all security group rules for an ENI, EC2 instance, or IP address |
| `sg_check_connectivity` | Check if source SG can reach destination SG on a given port |
| `sg_find_overly_permissive` | Find security groups with 0.0.0.0/0 or ::/0 on sensitive ports |
| `vpc_query_flow_logs` | Query VPC Flow Logs via CloudWatch Logs Insights |
| `nacl_describe_for_subnet` | Get NACL rules for a subnet, ENI, or instance |

### Security (3 tools)

| Tool | Description |
|------|-------------|
| `security_hub_findings` | Get active Security Hub findings filtered by severity |
| `iam_access_analyzer_findings` | Get IAM Access Analyzer findings for external access |
| `guardduty_findings` | Get recent GuardDuty threat detection findings |

### Audit / CloudTrail (6 tools)

| Tool | Description |
|------|-------------|
| `cloudtrail_lookup_events` | Look up CloudTrail management events by event name, resource, user, or type |
| `cloudtrail_who_changed` | Timeline of all state-changing API calls against a specific resource |
| `cloudtrail_user_activity` | All API actions by a user or role in a time window |
| `cloudtrail_resource_timeline` | Full state-change history for a resource by ARN |
| `cloudtrail_unusual_activity` | Detect unusual and potentially suspicious API activity |
| `cloudtrail_failed_auth` | Login failures, access denied events, and potential credential probing |

### CloudFormation (1 tool)

| Tool | Description |
|------|-------------|
| `describe_stacks` | List CloudFormation stacks with status and outputs |

### Tagging (7 tools)

| Tool | Description |
|------|-------------|
| `find_by_tag` | Find AWS resources by tag key/value pair, optionally filtered by resource type |
| `find_untagged` | Find resources missing required tags, grouped by service |
| `get_resource_tags` | Get all tags for specific resource ARNs |
| `tag_resources` | Add or update tags on resource ARNs — batch up to 20 (supports `dry_run`) |
| `untag_resources` | Remove tag keys from resource ARNs — batch up to 20 (supports `dry_run`) |
| `list_tag_keys` | List all tag keys in use across the account, detects naming inconsistencies |
| `enforce_tagging_policy` | Run account-wide tagging compliance check with per-service breakdown |

### Well-Architected (16 tools)

| Tool | Description |
|------|-------------|
| `wa_list_workloads` | List all Well-Architected workloads with risk counts, lenses, and improvement status |
| `wa_get_workload` | Get full workload details including regions, environment, lenses, and risk counts |
| `wa_create_workload` | Create a new Well-Architected workload |
| `wa_update_workload` | Update workload properties |
| `wa_delete_workload` | Permanently delete a workload and all review data (requires `confirm: true`) |
| `wa_get_review` | Get Well-Architected lens review summary with risk counts per pillar |
| `wa_list_questions` | List review questions for a pillar with risk levels |
| `wa_get_answer` | Get current answer for a specific question with all choices and selection state |
| `wa_answer_question` | Answer a review question by selecting best practices |
| `wa_get_improvements` | Get improvement recommendations for a pillar |
| `wa_create_milestone` | Create a named milestone that snapshots the current review state |
| `wa_list_milestones` | List all milestones for a workload with risk count trends |
| `wa_list_lenses` | List available lenses (AWS official and custom) |
| `wa_associate_lens` | Add one or more lenses to a workload for review |
| `wa_disassociate_lens` | Remove lenses from a workload (requires `confirm: true`) |
| `wa_consolidated_report` | Cross-workload risk summary for the entire account — executive dashboard view |

## MCP-Knowledge: Knowledge Base (6 tools)

| Tool | Description |
|------|-------------|
| `search_knowledge` | Search the OpenSearch knowledge base using text queries |
| `index_document` | Index a new document into the knowledge base |
| `get_document` | Retrieve a specific document by ID |
| `delete_document` | Delete a document by ID |
| `update_document` | Update specific fields of an existing document |
| `list_indices` | List all available knowledge base indices |

## MCP-GraphMem: Infrastructure Graph (13 tools)

| Category | Count | Scope |
|----------|-------|-------|
| Crawl | 3 | Account crawl, status tracking, graph statistics |
| Analysis | 5 | Dependencies, blast radius, impact simulation, SPOF detection, path finding |
| Discovery | 5 | Search, diff, compliance checks, unused resources, cost impact |

### Crawl (3 tools)

| Tool | Description |
|------|-------------|
| `graph_crawl_account` | Crawl AWS account and build the infrastructure graph. Scopes: full, vpc, compute, network, storage, identity |
| `graph_crawl_status` | Check the status and progress of a crawl by ID or get the latest |
| `graph_stats` | Get node/edge counts, breakdown by resource type, and last crawl time |

### Analysis (5 tools)

| Tool | Description |
|------|-------------|
| `graph_dependency_map` | Map upstream and downstream dependencies for a resource to a configurable depth |
| `graph_blast_radius` | Calculate which resources would be impacted if a given resource failed |
| `graph_impact_analysis` | Simulate remove/modify/fail action on a resource and detect SPOFs |
| `graph_single_points_of_failure` | Scan the graph for high-criticality single points of failure account-wide |
| `graph_network_path` | Find the shortest path between two resources in the graph |

### Discovery (5 tools)

| Tool | Description |
|------|-------------|
| `graph_search` | Search resources in the graph by keyword across name, ID, and description fields |
| `graph_diff` | Diff the current graph against the previous snapshot to show added/removed/modified resources |
| `graph_compliance_check` | Run compliance checks: public security groups, unencrypted resources, single-AZ, orphaned |
| `graph_unused_resources` | Find resources with no incoming graph edges (potentially unused) |
| `graph_cost_impact` | Estimate monthly cost at risk if a given resource fails, based on blast radius |
