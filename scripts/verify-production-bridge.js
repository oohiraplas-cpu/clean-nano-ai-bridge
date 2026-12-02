// Read-only Azure metadata and Bridge smoke tests. Never emit setting values or response bodies.
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const { PUBLISHED_TOOLS } = require('../src/server');
const { assessAzureReadiness } = require('../src/azureReadiness');
const { summarizeToolContract } = require('../src/toolContractSummary');
const { collectRuntimeEvidence } = require('../src/azureRuntimeEvidence');
const azure = args => JSON.parse(execFileSync('az', [...args, '--only-show-errors', '-o', 'json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 8000000 }));
const hash = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
async function main() {
  const apps = azure(['webapp', 'list']);
  const app = apps.find(a => a.name === 'clean-nano-ai-bridge');
  if (!app) throw new Error('configured_app_not_found');
  const args = ['--name', app.name, '--resource-group', app.resourceGroup];
  const settings = Object.fromEntries(azure(['webapp', 'config', 'appsettings', 'list', ...args]).map(s => [s.name, s.value]));
  const sourceBranch = settings.POWERAPPS_GITHUB_BRANCH || 'main';
  const sourceRoot = settings.POWERAPPS_GITHUB_ROOT || 'powerapps/CN_AI依頼台帳/Source';
  const report = { verificationCommit: process.env.GITHUB_SHA, mode: process.env.VERIFICATION_MODE || 'smoke', azure: { name: app.name, state: app.state, host: app.defaultHostName }, settingsPresent: Object.keys(settings).filter(k => /^(POWERAPPS_|DEPLOY_|PERMISSIONS_|MCP_API_KEY|TASK_STORE_BACKEND|SHAREPOINT_)/.test(k)).sort(), sourceBranch, sourceRoot, health: null, initialize: null, tools: null, smoke: {}, availability: {}, mutations: [] };
  const deploymentShaSetting = typeof settings.DEPLOYMENT_SHA === 'string' && /^[a-f0-9]{40}$/i.test(settings.DEPLOYMENT_SHA) ? settings.DEPLOYMENT_SHA.toLowerCase() : null;
  report.deploymentShaSetting = { present: Object.prototype.hasOwnProperty.call(settings, 'DEPLOYMENT_SHA'), value: deploymentShaSetting, matchesVerificationCommit: deploymentShaSetting !== null && deploymentShaSetting === String(process.env.GITHUB_SHA || '').toLowerCase(), trust: 'app_setting_written_by_deploy_workflow_not_independent' };
  try { report.azure.deployments = azure(['webapp', 'log', 'deployment', 'list', ...args]).slice(0, 3).map(d => ({ id: d.id, status: d.status, active: d.active, endTime: d.end_time, commitSha: typeof d.commitSha === 'string' && /^[a-f0-9]{40}$/i.test(d.commitSha) ? d.commitSha : null })); } catch { report.azure.deploymentMetadata = 'access_denied_or_unavailable'; }
  // Read-only Azure identity and RBAC observations. Never print tokens, settings values or role assignments.
  // A successful list request verifies query access, NOT sufficient permissions.
  const observed = {
    resourceIdMatched: typeof app.id === 'string' && /^\/subscriptions\/[^/]+\/resourceGroups\/[^/]+\/providers\/Microsoft\.Web\/sites\/[^/]+$/i.test(app.id) && app.id.split('/').pop().toLowerCase() === app.name.toLowerCase(),
    runtimeKeysPresent: ['POWERAPPS_RUNTIME_SOURCE_ADAPTER', 'POWERAPPS_RUNTIME_AUTH_MODE', 'POWERAPPS_RUNTIME_PAC_PROFILE_HOME', 'POWERAPPS_RUNTIME_SOURCE_MAP'].every(k => Object.prototype.hasOwnProperty.call(settings, k)),
    healthVerified: false,
    // Presence of configuration keys does not prove PAC CLI/profile/authentication or source mapping.
    pacProfileVerified: false, sourceMapVerified: false, deploymentShaMatched: false,
    managedIdentityAssigned: false, rbacReadVerified: false
  };
  try {
    const identity = azure(['webapp', 'identity', 'show', ...args]);
    const principalId = identity?.principalId;
    observed.managedIdentityAssigned = typeof principalId === 'string' && /^[0-9a-f-]{36}$/i.test(principalId);
    if (observed.managedIdentityAssigned && observed.resourceIdMatched) {
      const assignments = azure(['role', 'assignment', 'list', '--assignee', principalId, '--scope', app.id]);
      // Assignment listing is not proof of effective RBAC; remain unverified.
      observed.rbacReadVerified = false;
    }
  } catch {
    // Missing access or identity must remain unverified, not assumed healthy.
  }
  report.azureReadiness = null;
  const baseUrl = 'https://' + app.defaultHostName;
  const request = async (route, body) => {
    try {
      const response = await fetch(baseUrl + route, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', ...(settings.MCP_API_KEY ? { 'X-API-Key': settings.MCP_API_KEY } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(60000) });
      let data; try { data = await response.json(); } catch { data = null; }
      return { httpStatus: response.status, data };
    } catch { return { httpStatus: null, data: null }; }
  };
  const safe = r => {
    const s = r.data?.result?.structuredContent || r.data?.result || r.data;
    return { httpStatus: r.httpStatus, isError: r.data?.result?.isError === true || !!r.data?.error, status: typeof s?.status === 'string' && /^[a-z_]+$/.test(s.status) ? s.status : null, reason: typeof s?.reason === 'string' && /^[a-zA-Z0-9_ :.-]{1,150}$/.test(s.reason) ? s.reason : null, missingConfiguration: Array.isArray(s?.missingConfiguration) ? s.missingConfiguration.filter(k => /^[A-Z0-9_]+$/.test(k)) : [], ...(s?.summary ? { summary: s.summary } : {}), ...(s?.classification ? { classification: s.classification } : {}), ...(s?.recovery ? { recovery: { scope: s.recovery.scope, allowed: s.recovery.allowed, blockerCount: s.recovery.blockers?.length, applicationRecovery: s.recovery.applicationRecovery, excludedRuntimeDependencyCount: s.recovery.excludedRuntimeDependencyCount } } : {}) };
  };
  const call = async (name, params = {}) => {
    const r = await request('/mcp', { jsonrpc: '2.0', id: name, method: 'tools/call', params: { name, arguments: params } });
    report.smoke[name] = safe(r);
    return r.data?.result?.structuredContent || null;
  };
  // Right after a deploy the first request can time out while the app warms up.
  // Retry only transport failures (httpStatus null); a non-200 or non-ok health is never retried.
  let healthResponse = await request('/health');
  for (let attempt = 1; attempt < 3 && healthResponse.httpStatus === null; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 5000));
    healthResponse = await request('/health');
  }
  report.health = safe(healthResponse);
  const init = await request('/mcp', { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'production-readonly-verifier', version: '1' } } });
  report.initialize = { httpStatus: init.httpStatus, protocolVersion: init.data?.result?.protocolVersion || null, success: !!init.data?.result?.capabilities };
  const listing = await request('/mcp', { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  const actual = listing.data?.result?.tools;
  // The published list is a subset of the internal catalog, so its size is not fixed: compare the whole contract.
  report.tools = { httpStatus: listing.httpStatus, ...summarizeToolContract(actual, PUBLISHED_TOOLS) };
  if (report.mode !== 'baseline' && actual) {
    await call('health_check');
    if (actual.some(t => t.name === 'get_executive_policy')) await call('get_executive_policy', { query: '利益・未入金・銀行融資' });
    if (actual.some(t => t.name === 'get_executive_brief')) await call('get_executive_brief', { sources: [] });
    await call('get_powerapps_app');
    await call('get_powerapps_state');
    const source = await call('get_powerapps_source', { relativePath: 'App.pa.yaml' });
    if (actual.some(t => t.name === 'inspect_powerapps_structure')) await call('inspect_powerapps_structure', { branch: sourceBranch });
    if (actual.some(t => t.name === 'analyze_change_impact')) {
      if (source?.content && source.branch === sourceBranch) await call('analyze_change_impact', { branch: sourceBranch, changes: [{ relativePath: 'App.pa.yaml', content: source.content }] });
      else report.smoke.analyze_change_impact = { status: 'blocked', reason: 'canonical_source_unavailable' };
    }
    // run_powerapps_tests requires the server-issued state context; never fabricate one.
    if (source?.content && source.stateContext && source.stateSessionId) await call('run_powerapps_tests', { files: [{ relativePath: 'App.pa.yaml', content: source.content }], stateContext: source.stateContext, stateSessionId: source.stateSessionId });
    else report.smoke.run_powerapps_tests = { status: 'blocked', reason: source?.content ? 'state_context_unavailable' : 'source_unavailable' };
    await call('get_permissions', { targetType: 'powerapps_app' });
    if (actual.some(t => t.name === 'create_change_snapshot')) {
      if (settings.POWERAPPS_SNAPSHOT_DIR && report.smoke.inspect_powerapps_structure?.recovery?.allowed) {
        await call('create_change_snapshot', { branch: sourceBranch, recoveryScope: 'source_files_only' });
      } else report.smoke.create_change_snapshot = { status: 'blocked', reason: 'explicit_safe_snapshot_directory_or_source_recovery_not_available' };
    }
    // Every unexercised tool stays unverified; names being published never establishes readiness.
    for (const t of actual) {
      const smoke = report.smoke[t.name];
      report.availability[t.name] = smoke?.status === 'not_configured' ? 'not_configured' : smoke?.status === 'blocked' || (smoke && (smoke.httpStatus !== 200 || (smoke.isError && smoke.status !== 'incomplete'))) ? 'blocked' : smoke ? 'ready' : 'mock_verified_only';
    }
  }
  // Runtime source provenance is only accepted when the trusted adapter reports
  // a saved .msapp source and its digest. GitHub-only source is never accepted.
  // Only a trusted in-process PAC adapter can establish source provenance.
  // Remote MCP responses are caller-visible and cannot establish trustedAdapterVerified.
  const sourceProbe = null;
  // Azure deployment listing is read-only. Treat a SHA as independent only when
  // explicitly provided by Azure deployment metadata and strictly equal to the expected SHA.
  // Azure deployment IDs are opaque, even if they look like a 40-character SHA.
  // Only an explicitly named commit field in Azure deployment metadata is eligible.
  const shaPattern = /^[a-f0-9]{40}$/i;
  const activeDeployment = report.azure.deployments?.find(d => d.active === true);
  const azureDeploymentSha = typeof activeDeployment?.commitSha === 'string'
    && shaPattern.test(activeDeployment.commitSha) ? activeDeployment.commitSha : null;
  const deployment = {
    azureDeployedSha: azureDeploymentSha,
    expectedSha: process.env.EXPECTED_DEPLOYMENT_SHA || null,
    independentAzureSource: azureDeploymentSha !== null
  };
  const runtimeEvidence = collectRuntimeEvidence({ settings, deployment, pacProbe: sourceProbe });
  observed.pacProfileVerified = runtimeEvidence.pacProfileVerified;
  observed.sourceMapVerified = runtimeEvidence.sourceMapVerified;
  observed.deploymentShaMatched = runtimeEvidence.deploymentShaMatched;
  report.runtimeEvidence = runtimeEvidence;
  observed.healthVerified = report.health?.httpStatus === 200 && report.health.status === 'ok';
  // PAC runtime authentication and source-map validity require actual isolated runtime
  // checks. Presence of keys alone is never evidence of a working PAC profile.
  // A deployment SHA must be independently matched against the deployed revision.
  // RBAC listing confirms read access only, not effective authorization.
  report.azureReadiness = assessAzureReadiness(observed);
  const gate = report.health?.httpStatus === 200 && report.health.status === 'ok' && report.initialize.success && (report.mode === 'baseline' || report.tools.matchesCheckout === true);
  report.publicationGatePassed = gate;
  // Short separate notice: the main notice can be truncated before runtimeEvidence. Category only, never map contents.
  console.log('::notice title=Source map diagnostic::' + JSON.stringify({ sourceMapSchemaValid: report.runtimeEvidence?.sourceMapSchemaValid ?? null, sourceMapIssue: report.runtimeEvidence?.sourceMapIssue ?? null }));
  console.log('::notice title=Production Bridge evidence::' + JSON.stringify(report));
  console.log('::notice title=Deployment SHA evidence::' + JSON.stringify(report.deploymentShaSetting));
  if (!gate) process.exitCode = 1;
}
main().catch(() => { console.error('::error::Production verification could not read Azure metadata or complete safe requests; no setting values or response bodies emitted.'); process.exitCode = 1; });

