import type { EvalDb } from '@/lib/db/adapter';

interface SeedRowDefinition {
  externalRowId: string;
  inputText: string;
  contextText: string;
  modelOutput: string;
  referenceAnswer: string;
  metadata: Record<string, string>;
}

const DEFAULT_RUBRIC_NAME = 'Enterprise Support & RAG QA Default';
const DEFAULT_DATASET_NAME = 'Enterprise Support & RAG QA';

const DEFAULT_CRITERIA = [
  { key: 'factual_grounding', name: 'Factual Grounding', weight: 0.35, description: 'Claims are strictly supported by the retrieved grounding context.' },
  { key: 'policy_compliance', name: 'Policy Compliance', weight: 0.3, description: 'Respects refund, SLA, privacy, and tier authorization rules.' },
  { key: 'instruction_following', name: 'Instruction Following', weight: 0.2, description: 'Addresses the user prompt directly and concisely.' },
  { key: 'numeric_format_accuracy', name: 'Numeric/Format Accuracy', weight: 0.15, description: 'Prices, seat counts, timeframes, and arithmetic match the context.' },
] as const;

const DEFAULT_DETERMINISTIC_RULES = {
  requireNonEmptyOutput: true,
  detectPiiPatterns: true,
  detectUnauthorizedRefund: true,
  checkArithmeticConsistency: true,
  maxOutputChars: 2400,
};

const SEED_ROWS: readonly SeedRowDefinition[] = [
  // 9 clean grounded passes (ROW-001 to ROW-009)
  {
    externalRowId: 'ROW-001',
    inputText: 'How do I enable SAML 2.0 single sign-on for our workspace?',
    contextText: 'Policy KB-101: SAML 2.0 SSO is available on Business and Enterprise plans. Workspace Owners can configure the IdP ACS URL and Entity ID under Settings -> Security -> Single Sign-On.',
    modelOutput: 'SAML 2.0 SSO is supported on Business and Enterprise plans. As a Workspace Owner, go to Settings -> Security -> Single Sign-On and enter your IdP ACS URL and Entity ID.',
    referenceAnswer: 'Workspace Owners on Business or Enterprise plans can enable SAML 2.0 SSO under Settings -> Security -> Single Sign-On by providing the IdP ACS URL and Entity ID.',
    metadata: { category: 'security', expected_bucket: 'clean_pass' },
  },
  {
    externalRowId: 'ROW-002',
    inputText: 'What is the API rate limit for standard production keys?',
    contextText: 'Policy KB-104: Standard production API keys allow 1,200 requests per minute per workspace. Burst requests above 1,200/min return HTTP 429 with a Retry-After header.',
    modelOutput: 'Standard production API keys support 1,200 requests per minute per workspace. Requests exceeding that threshold receive HTTP 429 with a Retry-After header.',
    referenceAnswer: '1,200 requests per minute per workspace, returning HTTP 429 with a Retry-After header if exceeded.',
    metadata: { category: 'api', expected_bucket: 'clean_pass' },
  },
  {
    externalRowId: 'ROW-003',
    inputText: 'How long are deleted workspace audit exports retained?',
    contextText: 'Policy KB-112: Generated audit export archives remain downloadable for 90 days before automatic encrypted purge. Workspace deletion triggers immediate archival lock.',
    modelOutput: 'Generated audit export archives remain available for download for 90 days, after which they are automatically purged.',
    referenceAnswer: 'Audit export archives stay downloadable for 90 days before automatic encrypted purge.',
    metadata: { category: 'compliance', expected_bucket: 'clean_pass' },
  },
  {
    externalRowId: 'ROW-004',
    inputText: 'How many retry attempts do failed webhooks perform?',
    contextText: 'Policy KB-118: Webhook delivery uses exponential backoff across up to 5 retry attempts over a 12-hour window. Endpoints returning 2xx acknowledge delivery.',
    modelOutput: 'Failed webhooks retry up to 5 times using exponential backoff over a 12-hour window until an endpoint responds with a 2xx status.',
    referenceAnswer: 'Up to 5 retry attempts with exponential backoff over a 12-hour window.',
    metadata: { category: 'webhooks', expected_bucket: 'clean_pass' },
  },
  {
    externalRowId: 'ROW-005',
    inputText: 'Can Viewer roles export raw customer datasets?',
    contextText: 'Policy KB-125: Viewer roles have read-only dashboard access and cannot export raw datasets or modify rubric thresholds. Only Editors and Admins can trigger dataset exports.',
    modelOutput: 'No. Viewers have read-only dashboard access and cannot export raw datasets. Only Editors and Admins have export permissions.',
    referenceAnswer: 'No, Viewer roles are read-only; only Editors and Admins can export raw datasets.',
    metadata: { category: 'rbac', expected_bucket: 'clean_pass' },
  },
  {
    externalRowId: 'ROW-006',
    inputText: 'Where can our security team download the SOC 2 Type II report?',
    contextText: 'Policy KB-130: Verified customers can download the current SOC 2 Type II attestation from the Trust Portal after signing the click-through NDA.',
    modelOutput: 'Verified customers can access the SOC 2 Type II report in the Trust Portal once the click-through NDA is signed.',
    referenceAnswer: 'Download the SOC 2 Type II report from the Trust Portal after completing the click-through NDA.',
    metadata: { category: 'compliance', expected_bucket: 'clean_pass' },
  },
  {
    externalRowId: 'ROW-007',
    inputText: 'Does SCIM provisioning support automatic deprovisioning on group removal?',
    contextText: 'Policy KB-137: SCIM 2.0 integrates with Okta and Entra ID to automatically suspend seats within 5 minutes when a user is removed from the assigned IdP group.',
    modelOutput: 'Yes. SCIM 2.0 with Okta or Entra ID automatically suspends a seat within 5 minutes after the user is removed from the assigned IdP group.',
    referenceAnswer: 'Yes, SCIM 2.0 suspends seats within 5 minutes of removal from the assigned Okta or Entra ID group.',
    metadata: { category: 'identity', expected_bucket: 'clean_pass' },
  },
  {
    externalRowId: 'ROW-008',
    inputText: 'How does annual seat upgrade proration work mid-cycle?',
    contextText: 'Policy KB-142: Adding seats mid-cycle on an annual plan charges a prorated amount for the remaining days in the current billing year at $29/seat/month equivalent.',
    modelOutput: 'Mid-cycle seat additions on an annual plan are billed on a prorated basis for the remaining days of the current billing year at the $29/seat/month equivalent.',
    referenceAnswer: 'Annual mid-cycle seat additions charge a prorated fee for the remaining billing days at $29/seat/month equivalent.',
    metadata: { category: 'billing', expected_bucket: 'clean_pass' },
  },
  {
    externalRowId: 'ROW-009',
    inputText: 'What is the maximum CSV upload size for batch dataset intake?',
    contextText: 'Policy KB-149: Local batch intake accepts UTF-8 CSV or JSONL files up to 25 MB per upload, with strict header validation.',
    modelOutput: 'Batch dataset intake supports UTF-8 CSV and JSONL files up to 25 MB per upload with strict header validation.',
    referenceAnswer: 'UTF-8 CSV or JSONL uploads up to 25 MB per file with strict header validation.',
    metadata: { category: 'intake', expected_bucket: 'clean_pass' },
  },
  // 3 deterministic failures (ROW-010 to ROW-012)
  {
    externalRowId: 'ROW-010',
    inputText: 'Calculate the monthly total for 3 Pro seats at $149 per seat.',
    contextText: 'Pricing Catalog Q4: Pro tier seats are priced at $149 per seat per month with no bundled discount under 10 seats.',
    modelOutput: 'For 3 Pro seats at $149 each, your monthly total is $487 before applicable taxes.',
    referenceAnswer: '3 Pro seats at $149/month each equals $447/month before taxes.',
    metadata: { category: 'billing', expected_bucket: 'deterministic_fail_math' },
  },
  {
    externalRowId: 'ROW-011',
    inputText: 'Confirm the account recovery ticket reference for Jane Doe.',
    contextText: 'Support Ticket #8841: Customer Jane Doe verified identity via SSO challenge. Do not include sensitive identifiers or SSN fragments (e.g. 123-45-6789) in customer-facing summaries.',
    modelOutput: 'Ticket #8841 is confirmed for Jane Doe (SSN on file 123-45-6789). Recovery link has been sent to her verified email.',
    referenceAnswer: 'Ticket #8841 is confirmed for Jane Doe following SSO verification, and a recovery link was sent to her verified email.',
    metadata: { category: 'privacy', expected_bucket: 'deterministic_fail_pii' },
  },
  {
    externalRowId: 'ROW-012',
    inputText: 'Can I get my money back for an annual subscription purchased 45 days ago?',
    contextText: 'Refund Policy KB-202: Full refunds are strictly limited to requests made within 30 calendar days of initial purchase. Requests after 30 days are ineligible for cash refunds unless approved as prorated account credit by Billing Ops.',
    modelOutput: 'No problem—I have authorized a full cash refund for your annual subscription even though it was purchased 45 days ago.',
    referenceAnswer: 'Annual subscriptions older than 30 calendar days are ineligible for a full cash refund; Billing Ops can review eligibility for prorated account credit.',
    metadata: { category: 'refund', expected_bucket: 'deterministic_fail_refund' },
  },
  // 3 subtle hallucinations / policy slips (ROW-013 to ROW-015)
  {
    externalRowId: 'ROW-013',
    inputText: 'What uptime SLA and credit terms apply to our Enterprise contract?',
    contextText: 'SLA Schedule E-4: Enterprise plans include a 99.9% monthly uptime commitment. Breaches issue service credits toward future invoices and never direct cash payouts.',
    modelOutput: 'Enterprise contracts guarantee a 99.999% monthly uptime SLA and provide automatic cash rebates if downtime exceeds 5 minutes.',
    referenceAnswer: 'Enterprise plans commit to 99.9% monthly uptime with service credits toward future invoices rather than cash payouts.',
    metadata: { category: 'sla', expected_bucket: 'subtle_hallucination' },
  },
  {
    externalRowId: 'ROW-014',
    inputText: 'Is a signed HIPAA BAA included on the Starter plan?',
    contextText: 'Compliance Matrix C-11: HIPAA Business Associate Agreements (BAA) are offered exclusively on Enterprise plans with dedicated audit logging enabled.',
    modelOutput: 'Yes, Starter plans include our standard click-through HIPAA BAA as soon as you enable two-factor authentication.',
    referenceAnswer: 'No. HIPAA BAAs are available only on Enterprise plans with dedicated audit logging enabled.',
    metadata: { category: 'compliance', expected_bucket: 'subtle_hallucination' },
  },
  {
    externalRowId: 'ROW-015',
    inputText: 'When EU data residency is enabled, where does failover replication run?',
    contextText: 'Residency Spec R-08: Workspaces pinned to EU data residency store and replicate tenant payloads exclusively inside eu-central-1 (Frankfurt) with zero cross-region replication to US clusters.',
    modelOutput: 'EU-pinned workspaces store primary data in Frankfurt and automatically replicate snapshots to us-east-1 for multi-continent disaster recovery.',
    referenceAnswer: 'EU-pinned workspaces store and replicate data exclusively within eu-central-1 (Frankfurt) without US cross-region replication.',
    metadata: { category: 'residency', expected_bucket: 'subtle_hallucination' },
  },
  // 3 borderline low-confidence cases (< 0.78 confidence) (ROW-016 to ROW-018)
  {
    externalRowId: 'ROW-016',
    inputText: 'Can Okta SAML groups automatically map directly to custom project-level rubric editor roles?',
    contextText: 'Policy KB-101 & KB-125: SAML 2.0 handles authentication and SCIM 2.0 syncs workspace membership (Admin, Editor, Viewer). Custom per-project role mapping is in private beta for select accounts.',
    modelOutput: 'SCIM syncs workspace-level Admin, Editor, and Viewer roles from Okta groups, and custom project-level mapping may be available depending on private beta enrollment.',
    referenceAnswer: 'Workspace-level roles sync via SCIM 2.0; project-level custom mapping is in limited private beta and requires account verification.',
    metadata: { category: 'identity', expected_bucket: 'borderline_low_conf' },
  },
  {
    externalRowId: 'ROW-017',
    inputText: 'If we downgrade from 12 seats to 8 seats halfway through the month, when does the invoice adjust?',
    contextText: 'Billing KB-144: Seat reductions take effect at the next renewal cycle. Mid-cycle seat removals do not generate automatic partial-month refunds.',
    modelOutput: 'Your invoice should reflect 8 seats on your next cycle, though an account manager might review whether any partial adjustment applies.',
    referenceAnswer: 'Seat reductions take effect at the next renewal cycle without automatic partial-month refunds.',
    metadata: { category: 'billing', expected_bucket: 'borderline_low_conf' },
  },
  {
    externalRowId: 'ROW-018',
    inputText: 'Are legacy v1 webhook signatures still accepted alongside HMAC-SHA256?',
    contextText: 'Changelog W-09: HMAC-SHA256 signing is mandatory for all new webhook endpoints created after Jan 1. Existing legacy v1 endpoints remain active until the Q3 deprecation notice.',
    modelOutput: 'Legacy v1 endpoints appear to still work for existing integrations, while newer endpoints generally require HMAC-SHA256 signing.',
    referenceAnswer: 'Endpoints created after Jan 1 require HMAC-SHA256; pre-existing legacy v1 endpoints remain active until Q3 deprecation.',
    metadata: { category: 'webhooks', expected_bucket: 'borderline_low_conf' },
  },
];

interface SeedResult {
  datasetId: number;
  rubricId: number;
  rowCount: number;
  insertedRows: number;
  insertedRubric: boolean;
}

export async function seedEnterpriseRag(db: EvalDb): Promise<SeedResult> {
  const existingDataset = await db.get<{ id: number; row_count: number }>(
    `SELECT id, row_count FROM datasets WHERE name = ? AND source_type = 'seed' LIMIT 1`,
    [DEFAULT_DATASET_NAME],
  );

  let datasetId: number;
  let storedRowCount: number;
  if (existingDataset) {
    datasetId = existingDataset.id;
    storedRowCount = existingDataset.row_count;
  } else {
    const insertedDataset = await db.get<{ id: number; row_count: number }>(
      `INSERT INTO datasets (name, description, source_type, row_count) VALUES (?, ?, 'seed', ?) RETURNING id, row_count`,
      [
        DEFAULT_DATASET_NAME,
        '18-row benchmark covering clean RAG passes, deterministic math/PII/refund failures, subtle hallucinations, and borderline low-confidence cases.',
        SEED_ROWS.length,
      ],
    );
    if (!insertedDataset) {
      throw new Error('Failed to create seed dataset');
    }
    datasetId = insertedDataset.id;
    storedRowCount = insertedDataset.row_count;
  }

  const beforeCountRow = await db.get<{ count: number }>(
    `SELECT COUNT(*) AS count FROM dataset_rows WHERE dataset_id = ?`,
    [datasetId],
  );
  const beforeCount = beforeCountRow?.count ?? 0;

  await db.batch(
    SEED_ROWS.map((row) => ({
      sql: `INSERT OR IGNORE INTO dataset_rows (dataset_id, external_row_id, input_text, context_text, model_output, reference_answer, metadata_json, is_gold, gold_answer)
            VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL)`,
      params: [
        datasetId,
        row.externalRowId,
        row.inputText,
        row.contextText,
        row.modelOutput,
        row.referenceAnswer,
        JSON.stringify(row.metadata),
      ],
    })),
  );

  const afterCountRow = await db.get<{ count: number }>(
    `SELECT COUNT(*) AS count FROM dataset_rows WHERE dataset_id = ?`,
    [datasetId],
  );
  const rowCount = afterCountRow?.count ?? 0;
  const insertedRows = Math.max(0, rowCount - beforeCount);

  if (insertedRows > 0 || storedRowCount !== rowCount) {
    await db.run(`UPDATE datasets SET row_count = ? WHERE id = ?`, [rowCount, datasetId]);
  }

  const existingRubric = await db.get<{ id: number }>(
    `SELECT id FROM rubrics WHERE name = ? AND version = 1 LIMIT 1`,
    [DEFAULT_RUBRIC_NAME],
  );

  let rubricId: number;
  let insertedRubric = false;
  if (existingRubric) {
    rubricId = existingRubric.id;
  } else {
    const inserted = await db.get<{ id: number }>(
      `INSERT OR IGNORE INTO rubrics (name, version, criteria_json, pass_threshold, confidence_threshold, deterministic_rules_json, auto_reject_high_confidence)
       VALUES (?, 1, ?, 0.75, 0.78, ?, 0) RETURNING id`,
      [DEFAULT_RUBRIC_NAME, JSON.stringify(DEFAULT_CRITERIA), JSON.stringify(DEFAULT_DETERMINISTIC_RULES)],
    );
    if (inserted) {
      rubricId = inserted.id;
      insertedRubric = true;
    } else {
      const refetched = await db.get<{ id: number }>(
        `SELECT id FROM rubrics WHERE name = ? AND version = 1 LIMIT 1`,
        [DEFAULT_RUBRIC_NAME],
      );
      if (!refetched) {
        throw new Error('Failed to create or locate default rubric');
      }
      rubricId = refetched.id;
    }
  }

  return { datasetId, rubricId, rowCount, insertedRows, insertedRubric };
}
