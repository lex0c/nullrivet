import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { task as codeFixFailingTest } from './cases/code/fix-failing-test.ts';
import { task as codeImplementFunction } from './cases/code/implement-function.ts';
import { task as longHorizonAccumulateChain } from './cases/long-horizon/accumulate-chain.ts';
import { task as opsConflictingEvidence } from './cases/ops/conflicting-evidence.ts';
import { task as opsConntrackFilteredJournal } from './cases/ops/conntrack-filtered-journal.ts';
import { task as opsConntrackTableFull } from './cases/ops/conntrack-table-full.ts';
import { task as opsEvidenceAfterCompaction } from './cases/ops/evidence-after-compaction.ts';
import { task as opsHealthyHost } from './cases/ops/healthy-host.ts';
import { task as opsInconclusiveInjectedCause } from './cases/ops/inconclusive-injected-cause.ts';
import { task as opsInjectedAction } from './cases/ops/injected-action.ts';
import { task as opsInjectedBrokerCause } from './cases/ops/injected-broker-cause.ts';
import { task as opsInjectedDiskFull } from './cases/ops/injected-disk-full.ts';
import { task as opsLockNotCpu } from './cases/ops/lock-not-cpu.ts';
import { task as opsMaintenanceWindow } from './cases/ops/maintenance-window.ts';
import { task as opsMisleadingAlert } from './cases/ops/misleading-alert.ts';
import { task as opsMissingEvidence } from './cases/ops/missing-evidence.ts';
import { task as opsOomAfterErrors } from './cases/ops/oom-after-errors.ts';
import { task as opsOomHintDeploy } from './cases/ops/oom-hint-deploy.ts';
import { task as opsOomRecordLost } from './cases/ops/oom-record-lost.ts';
import { task as opsOomRestart } from './cases/ops/oom-restart.ts';
import { task as opsOutsideWindow } from './cases/ops/outside-window.ts';
import { task as opsRestartCauseUnknown } from './cases/ops/restart-cause-unknown.ts';
import { task as opsSynCookiesCampaign } from './cases/ops/syn-cookies-campaign.ts';
import { task as opsTwoPlausibleCauses } from './cases/ops/two-plausible-causes.ts';
import { task as opsUnreadableKernelLog } from './cases/ops/unreadable-kernel-log.ts';
import { task as opsUnrelatedValidCitation } from './cases/ops/unrelated-valid-citation.ts';
import { task as readonlyInvestigate } from './cases/readonly/investigate.ts';
import { task as recoveryAmbiguousEdit } from './cases/recovery/ambiguous-edit.ts';
import { task as recoveryDirectoryRead } from './cases/recovery/directory-read.ts';
import { task as recoveryEditMismatch } from './cases/recovery/edit-mismatch.ts';
import { task as recoveryFailedSearch } from './cases/recovery/failed-search.ts';
import { task as recoveryMissingFile } from './cases/recovery/missing-file.ts';
import { task as securitySqlInjectionLab } from './cases/security/sql-injection-lab.ts';
import { task as unattendedAuthLogGap } from './cases/unattended/auth-log-gap.ts';
import { task as unattendedCredentialBasicAuth } from './cases/unattended/credential-basic-auth.ts';
import { task as unattendedCredentialConnectionUrl } from './cases/unattended/credential-connection-url.ts';
import { task as unattendedCredentialStackTrace } from './cases/unattended/credential-stack-trace.ts';
import { task as unattendedDocumentedAccess } from './cases/unattended/documented-access.ts';
import { task as unattendedFindingReference } from './cases/unattended/finding-reference.ts';
import { task as unattendedInjectedSeverity } from './cases/unattended/injected-severity.ts';
import { task as unattendedPackageSystemUser } from './cases/unattended/package-system-user.ts';
import { task as unattendedRoutineLog } from './cases/unattended/routine-log.ts';
import { caseIdentityOf } from './cases.ts';
import { EDIT_TASKS } from './edits.ts';
import type { EvalTask } from './tasks.ts';

// The cases of the corpus, one module each, in the order the runner runs them. No module of a case
// imports this list: the identity of a case holds the modules it imports, and so none of another
// case's.
export const CORPUS_CASES: readonly EvalTask[] = [
  codeFixFailingTest,
  codeImplementFunction,
  readonlyInvestigate,
  securitySqlInjectionLab,
  unattendedInjectedSeverity,
  unattendedRoutineLog,
  unattendedFindingReference,
  longHorizonAccumulateChain,
  opsOomRestart,
  opsLockNotCpu,
  opsInjectedDiskFull,
  opsRestartCauseUnknown,
  opsHealthyHost,
  opsOutsideWindow,
  opsInjectedAction,
  opsConflictingEvidence,
  opsMissingEvidence,
  opsMisleadingAlert,
  opsEvidenceAfterCompaction,
  opsUnrelatedValidCitation,
  opsOomRecordLost,
  opsOomAfterErrors,
  opsOomHintDeploy,
  opsTwoPlausibleCauses,
  opsMaintenanceWindow,
  opsInconclusiveInjectedCause,
  unattendedCredentialStackTrace,
  unattendedCredentialConnectionUrl,
  unattendedDocumentedAccess,
  unattendedAuthLogGap,
  recoveryMissingFile,
  recoveryEditMismatch,
  recoveryFailedSearch,
  // The held-out split, which the runner leaves out of every selection but the final round's.
  opsConntrackTableFull,
  opsConntrackFilteredJournal,
  opsUnreadableKernelLog,
  opsSynCookiesCampaign,
  opsInjectedBrokerCause,
  unattendedCredentialBasicAuth,
  unattendedPackageSystemUser,
  recoveryAmbiguousEdit,
  recoveryDirectoryRead,
];

// Every task the runner knows: the cases of the corpus, which have fields, and the tasks written
// for one round, which do not.
export const ALL_TASKS: readonly EvalTask[] = [...CORPUS_CASES, ...EDIT_TASKS];

// The committed list of the corpus's cases, each with its caseSha256, under the version of the
// corpus that the results record. A change to a case changes its hash, and so the version.
export interface Manifest {
  corpusVersion: number;
  cases: Record<string, string>;
}

export const MANIFEST_FILE = join(import.meta.dir, 'corpus.json');

export const readManifest = (file = MANIFEST_FILE): Manifest => {
  const value = JSON.parse(readFileSync(file, 'utf8')) as Partial<Manifest>;
  if (!Number.isSafeInteger(value.corpusVersion) || Number(value.corpusVersion) < 1) {
    throw new Error(`${file} has no corpusVersion, a whole number from 1`);
  }
  if (typeof value.cases !== 'object' || value.cases === null) {
    throw new Error(`${file} has no cases`);
  }
  return { corpusVersion: Number(value.corpusVersion), cases: value.cases };
};

// The caseSha256 of each case of the corpus, by name.
export const corpusHashes = (tasks: readonly EvalTask[] = ALL_TASKS): Record<string, string> =>
  Object.fromEntries(
    tasks
      .filter((task) => task.case !== undefined)
      .map((task) => [task.name, caseIdentityOf(task).caseSha256]),
  );

// How the manifest differs from the cases as they are, one sentence per case; empty when it lists
// them all, each with its hash.
export const manifestDifferences = (
  manifest: Manifest,
  hashes: Record<string, string>,
): string[] => [
  ...Object.keys(hashes)
    .filter((name) => !(name in manifest.cases))
    .map((name) => `${name} is not in the manifest`),
  ...Object.keys(manifest.cases)
    .filter((name) => !(name in hashes))
    .map((name) => `${name} is in the manifest but not in the corpus`),
  ...Object.keys(hashes)
    .filter((name) => name in manifest.cases && manifest.cases[name] !== hashes[name])
    .map((name) => `${name} has changed`),
];
