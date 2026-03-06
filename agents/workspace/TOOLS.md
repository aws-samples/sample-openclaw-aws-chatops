# Tool Reference

## Environment
- Region: us-east-1
- Tools accessed via mcporter (MCP proxy)
- 3 MCP servers: ops, knowledge, graphmem
- Total: 95 tools

---

## ops — 76 tools, 12 categories

### Compute (10)
- ops.describe_instances — List EC2 instances with state, type, name, and tags
- ops.describe_services — List ECS services with task counts and status
- ops.list_functions — List Lambda functions with runtime, memory, and last modified
- ops.describe_function — Get details of a single Lambda function
- ops.describe_domains — Get OpenSearch domain health and configuration
- ops.describe_load_balancers — List ALBs with DNS name, state, and type
- ops.describe_target_health — Get target health status for a target group
- ops.describe_auto_scaling_groups — List Auto Scaling groups with desired, min, and max capacity
- ops.list_clusters — List EKS clusters
- ops.describe_cluster — Get details of an EKS cluster

### Monitoring (3)
- ops.get_metrics — Get CloudWatch metrics for any AWS resource
- ops.get_alarms — List CloudWatch alarms and their current states
- ops.get_log_events — Get recent CloudWatch log entries with optional filter

### Cost & Optimization (4)
- ops.get_cost_report — Get AWS cost breakdown by service for a time period
- ops.cost_forecast — Get AWS spending forecast for upcoming months
- ops.compute_optimizer_recommendations — Get Compute Optimizer right-sizing for EC2, Lambda, EBS, and ECS
- ops.unused_resources — Find unused resources: unattached EBS, unused EIPs, stopped EC2

### Storage & Messaging (8)
- ops.list_buckets — List S3 buckets with creation date
- ops.list_objects — List objects in an S3 bucket
- ops.describe_db_instances — List RDS database instances with engine, status, and size
- ops.list_queues — List SQS queues
- ops.get_queue_attributes — Get SQS queue attributes including message count and age
- ops.publish_notification — Send an SNS notification to a topic
- ops.describe_volumes — List EBS volumes with state, size, type, and attachment info
- ops.describe_snapshots — List EBS snapshots with state, size, and description

### Network Diagnostics (7)
- ops.reachability_analyze_path — Start VPC Reachability Analyzer analysis between two resources
- ops.reachability_get_result — Get results of a previously started Reachability Analyzer analysis
- ops.sg_describe_rules_for_resource — Get all SG rules for an ENI, EC2 instance, or IP address
- ops.sg_check_connectivity — Check if source SG can reach destination SG on a given port
- ops.sg_find_overly_permissive — Find SGs with 0.0.0.0/0 on sensitive ports (SSH, RDP, databases)
- ops.vpc_query_flow_logs — Query VPC Flow Logs via CloudWatch Logs Insights
- ops.nacl_describe_for_subnet — Get NACL rules for a subnet, ENI, or instance

### Security (3)
- ops.security_hub_findings — Get active Security Hub findings filtered by severity
- ops.iam_access_analyzer_findings — Get IAM Access Analyzer findings for external access
- ops.guardduty_findings — Get recent GuardDuty threat detection findings

### Change Audit (6)
- ops.cloudtrail_lookup_events — Look up CloudTrail management events by event name, resource, user, or type
- ops.cloudtrail_who_changed — Timeline of all state-changing API calls against a specific resource
- ops.cloudtrail_user_activity — All API actions by a user or role in a time window
- ops.cloudtrail_resource_timeline — Full state-change history for a resource by ARN
- ops.cloudtrail_unusual_activity — Detect unusual API activity (IAM changes, security config mods, access denied)
- ops.cloudtrail_failed_auth — Login failures, access denied events, and credential probing detection

### CloudFormation (1)
- ops.describe_stacks — List CloudFormation stacks with status and outputs

### Systems Manager (8)
- ops.list_commands — List recent SSM Run Command history
- ops.get_command_invocation — Get SSM command invocation result for an instance
- ops.ssm_list_documents — List SSM documents (Automation, Command, Policy)
- ops.ssm_describe_document — Get parameter schema and description for an SSM document
- ops.ssm_get_command_output — Get stdout/stderr for a Run Command
- ops.ssm_start_automation — Start an SSM Automation runbook (requires confirm: true)
- ops.ssm_get_automation_status — Get status and step details for an SSM Automation execution
- ops.ssm_cancel_automation — Cancel a running SSM Automation execution (requires confirm: true)

### Tagging (7)
- ops.find_by_tag — Find AWS resources by tag key/value pair
- ops.find_untagged — Find resources missing required tags with compliance summary
- ops.get_resource_tags — Get all tags for specific resource ARNs
- ops.tag_resources — Add or update tags on resource ARNs (batch, max 20; dry_run default)
- ops.untag_resources — Remove tag keys from resource ARNs (batch, max 20; dry_run default)
- ops.list_tag_keys — List all tag keys in use across the account
- ops.enforce_tagging_policy — Run account-wide tagging compliance check with report

### Well-Architected (16)
- ops.wa_list_workloads — List all workloads with risk counts, lenses, and improvement status
- ops.wa_get_workload — Get full workload details including description, regions, and risk counts
- ops.wa_create_workload — Create a new workload (requires name, description, environment, review owner)
- ops.wa_update_workload — Update workload properties
- ops.wa_delete_workload — Permanently delete a workload (requires confirm: true)
- ops.wa_list_questions — List pillar questions with risk levels
- ops.wa_get_answer — Get current answer for a specific question with all choices
- ops.wa_answer_question — Answer a review question by selecting best practices
- ops.wa_get_improvements — Get improvement recommendations for a pillar
- ops.wa_get_review — Get lens review summary with risk counts per pillar
- ops.wa_create_milestone — Create a named milestone that snapshots the current review state
- ops.wa_list_milestones — List all milestones with risk count trends
- ops.wa_list_lenses — List available lenses (AWS official and custom)
- ops.wa_associate_lens — Add lenses to a workload for review
- ops.wa_disassociate_lens — Remove lenses from a workload (requires confirm: true)
- ops.wa_consolidated_report — Cross-workload risk summary for the entire account

### Backup & Recovery (3)
- ops.list_backup_plans — List AWS Backup plans with schedule and retention settings
- ops.list_backup_vaults — List AWS Backup vaults with encryption and recovery point counts
- ops.describe_backup_policy — Get backup policy details for a resource or vault

---

## knowledge — 6 tools

- knowledge.search_knowledge — Search the knowledge base by text query
- knowledge.index_document — Store a new document (title, content, tags, type, confidence)
- knowledge.get_document — Retrieve a document by ID
- knowledge.delete_document — Delete a document by ID
- knowledge.update_document — Update fields on an existing document
- knowledge.list_indices — List all knowledge base indices

---

## graphmem — 13 tools, 3 categories

### Crawl (3)
- graphmem.graph_crawl_account — Crawl live AWS account and build directed dependency graph
- graphmem.graph_crawl_status — Check status of an in-progress crawl
- graphmem.graph_stats — Get node/edge counts and resource type breakdown

### Analysis (5)
- graphmem.graph_dependency_map — Upstream/downstream traversal from any resource
- graphmem.graph_blast_radius — What breaks if a resource fails (downstream impact)
- graphmem.graph_impact_analysis — Detect single points of failure across infrastructure
- graphmem.graph_single_points_of_failure — Find resources with no redundancy
- graphmem.graph_network_path — Shortest path between any two resources

### Discovery (5)
- graphmem.graph_search — Keyword search across all resource types
- graphmem.graph_diff — Compare two crawl snapshots to detect drift
- graphmem.graph_compliance_check — Find unencrypted resources, open SGs, missing flow logs
- graphmem.graph_unused_resources — Find orphaned/disconnected resources in the graph
- graphmem.graph_cost_impact — Estimate cost impact of resource groups
