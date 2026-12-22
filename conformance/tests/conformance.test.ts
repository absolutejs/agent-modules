import { describe, expect, test } from "bun:test";
import {
  agentCertificationDigest,
  createAgentCertification,
  conformanceCatalog,
  conformanceSuites,
  executionAdapterSuites,
  passesExecutionAdapterConformance,
  inspectAgentConformance,
  assertConformance,
  runA2aConformance,
  runArazzoConformance,
  runCapabilityConformance,
  runControlConformance,
  runDurableExecutionBoundaryConformance,
  runEffectAdapterRegistryConformance,
  runEffectAdapterExecutionConformance,
  runEffectAdapterInstallationConformance,
  runEffectEvidenceConformance,
  runEffectReconciliationRuntimeConformance,
  runEffectRecoveryConformance,
  runExecutionConformance,
  runMcpConformance,
  runTaskConformance,
  runWebMcpConformance,
  type CapabilityConformanceHarness,
} from "../src";

const capabilityHarness = (): CapabilityConformanceHarness => {
  const capabilities = new Map<
    string,
    {
      actorId: string;
      origin: string;
      operations: ReadonlyArray<string>;
      remaining: number;
    }
  >();
  let lock = Promise.resolve();
  return {
    issue: async ({ actorId, allowedOrigin, maximumUses, operations }) => {
      const id = crypto.randomUUID();
      capabilities.set(id, {
        actorId,
        operations,
        origin: new URL(allowedOrigin).origin,
        remaining: maximumUses,
      });
      return id;
    },
    use: async (id, request) => {
      const previous = lock;
      let release = () => {};
      lock = new Promise<void>((resolve) => {
        release = resolve;
      });
      await previous;
      try {
        const capability = capabilities.get(id);
        if (!capability) throw new Error("unknown capability");
        if (capability.actorId !== request.actorId)
          throw new Error("actor mismatch");
        if (!capability.operations.includes(request.operation))
          throw new Error("outside scope");
        if (new URL(request.destination).origin !== capability.origin)
          throw new Error("destination mismatch");
        if (capability.remaining < 1) throw new Error("replay");
        capability.remaining -= 1;
        return true;
      } finally {
        release();
      }
    },
  };
};

describe("agent conformance runners", () => {
  test("a safe capability implementation passes every adversarial case", async () => {
    const result = await runCapabilityConformance(capabilityHarness);
    expect(result.passed).toBe(5);
    expect(result.failed).toBe(0);
    expect(assertConformance(result)).toBe(result);
  });

  test("reports a task ownership vulnerability without hiding it", async () => {
    const result = await runTaskConformance(() => ({
      cancel: async () => true,
      create: async () => "task-1",
      get: async () => true,
    }));
    expect(result.failed).toBe(1);
    expect(() => assertConformance(result)).toThrow("conformance scenario");
  });

  test("covers execution quarantine and kill-switch ordering", async () => {
    const effects = new Map<string, string>();
    expect(
      (
        await runExecutionConformance(() => ({
          enqueue: async (key) => {
            if (!effects.has(key)) effects.set(key, "pending");
            return key;
          },
          run: async (id, outcome = "success") => {
            effects.set(id, outcome);
          },
          status: async (id) => effects.get(id) ?? "missing",
          reconcile: async (id) => {
            effects.set(id, "succeeded");
          },
        }))
      ).failed,
    ).toBe(0);
    let disabled = false;
    let observed = false;
    expect(
      (
        await runControlConformance(() => ({
          disabled: async () => disabled,
          revoke: async () => {
            disabled = true;
            observed = disabled;
          },
          sourceSawDisabled: () => observed,
        }))
      ).failed,
    ).toBe(0);
  });

  test("covers the complete durable execution boundary", async () => {
    const yes = async () => true;
    const result = await runDurableExecutionBoundaryConformance(() => ({
      concurrentDispatchExecutesOnce: yes,
      crashRecoveryCompletesOnce: yes,
      drainStopsClaimsUntilResume: yes,
      expiredLeaseRecoversOnce: yes,
      mutatedInputIsRejected: yes,
      replayIsRejected: yes,
      tenantInventoryIsIsolated: yes,
      unknownOutcomeRequiresReconciliation: yes,
    }));

    expect(result.failed).toBe(0);
    expect(result.passed).toBe(8);
  });

  test("covers certified effect adapter activation", async () => {
    const yes = async () => true;
    const result = await runEffectAdapterRegistryConformance(() => ({
      descriptorDriftDeactivates: yes,
      evidenceRevocationStopsExecution: yes,
      outOfScopeEffectIsRejected: yes,
      reconciliationSetupIsValidated: yes,
      staleCertificationIsRejected: yes,
      uncertifiedActivationIsRejected: yes,
    }));

    expect(result.failed).toBe(0);
    expect(result.passed).toBe(6);
  });

  test("covers tenant-scoped effect adapter installations", async () => {
    const yes = async () => true;
    const result = await runEffectAdapterInstallationConformance(() => ({
      descriptorDriftStopsInstallation: yes,
      destinationAndCredentialScopeIsExact: yes,
      installationStartsDisabled: yes,
      spendRequiresBoundMandateAndBudget: yes,
      tenantCannotUseAnotherInstallation: yes,
    }));

    expect(result.failed).toBe(0);
    expect(result.passed).toBe(5);
  });

  test("covers installed effect adapter execution", async () => {
    const yes = async () => true;
    const result = await runEffectAdapterExecutionConformance(() => ({
      authorizationPrecedesCredentialResolution: yes,
      capabilityMismatchStopsExecution: yes,
      exactCredentialsAreResolved: yes,
      executionContextIsBound: yes,
      unknownOutcomeIsQuarantined: yes,
    }));

    expect(result.failed).toBe(0);
    expect(result.passed).toBe(5);
  });

  test("covers evidence-bound unknown-effect recovery", async () => {
    const yes = async () => true;
    const result = await runEffectRecoveryConformance(() => ({
      authorizationPrecedesEvidenceVerification: yes,
      concurrentResolutionHasOneWinner: yes,
      crossTenantResolutionIsRejected: yes,
      invalidEvidenceLeavesEffectUnknown: yes,
      reconciliationHistoryIsRetained: yes,
      retryRequiresConfirmedNotApplied: yes,
    }));

    expect(result.failed).toBe(0);
    expect(result.passed).toBe(6);
  });

  test("covers verified provider effect evidence ingestion", async () => {
    const yes = async () => true;
    const result = await runEffectEvidenceConformance(() => ({
      duplicateDeliveryResumesReconciliation: yes,
      evidenceBindingCannotChange: yes,
      normalizedEvidenceExcludesRawPayload: yes,
      signaturePrecedesPersistence: yes,
    }));

    expect(result.failed).toBe(0);
    expect(result.passed).toBe(4);
  });

  test("covers leased provider-query reconciliation", async () => {
    const yes = async () => true;
    const result = await runEffectReconciliationRuntimeConformance(() => ({
      authorizationPrecedesQueryCredentials: yes,
      failuresRetainOnlySafeHealthCodes: yes,
      queryEvidenceIsNormalized: yes,
      requiredReferencePrecedesQueryCredentials: yes,
      replicaLeasePreventsDuplicateQuery: yes,
      staleAttemptCannotQuarantineNewLease: yes,
      tenantScopedRunDoesNotCrossTenant: yes,
    }));

    expect(result.failed).toBe(0);
    expect(result.passed).toBe(7);
  });

  test("emits a deterministic signed certification artifact", async () => {
    const report = await runCapabilityConformance(capabilityHarness);
    const certificate = await createAgentCertification({
      issuer: "test",
      evidenceReference: "test-run",
      expiresAt: "2099-01-01T00:00:00.000Z",
      subject: {
        descriptorDigest: "sha256:" + "0".repeat(64),
        name: "agent.example",
        version: "1.0.0",
      },
      reports: [report],

      sign: (digest) => ({ digest, kid: "release-key" }),
    });
    expect(certificate.passed).toBe(true);
    expect(await agentCertificationDigest(certificate)).toBe(
      certificate.digest,
    );
    expect(certificate.digest).toStartWith("sha256:");
    expect(certificate.proof).toEqual({
      digest: certificate.digest,
      kid: "release-key",
    });
  });

  test("runs the accepted and emerging agent protocol profiles", async () => {
    const yes = async () => true;
    const reports = await Promise.all([
      runA2aConformance(() => ({
        crossCallerTaskHidden: yes,
        protocolVersionEnforced: yes,
        requiredExtensionEnforced: yes,
        terminalSubscriptionRejected: yes,
        unsafePushUrlRejected: yes,
      })),
      runMcpConformance(() => ({
        negotiatedVersionEnforced: yes,
        taskOwnerIsolation: yes,
        unknownSessionRejected: yes,
        unsafeElicitationUrlRejected: yes,
        urlElicitationRequiresCapability: yes,
      })),
      runArazzoConformance(() => ({
        cycleRejected: yes,
        dependenciesRespected: yes,
        insecureDiscoveryRejected: yes,
        policyRunsBeforeEffect: yes,
        unsupportedFailsBeforeEffect: yes,
      })),
      runWebMcpConformance(() => ({
        abortUnregisters: yes,
        crossOriginRestricted: yes,
        invalidInputDeniedBeforeEffect: yes,
        missingPolicyDenied: yes,
        poisonedMetadataRejected: yes,
      })),
    ]);
    expect(reports.map(({ failed }) => failed)).toEqual([0, 0, 0, 0]);
    expect(reports.map(({ passed }) => passed)).toEqual([5, 5, 5, 5]);
  });

  test("reports a standards vulnerability without hiding it", async () => {
    const yes = async () => true;
    const result = await runWebMcpConformance(() => ({
      abortUnregisters: yes,
      crossOriginRestricted: yes,
      invalidInputDeniedBeforeEffect: yes,
      missingPolicyDenied: async () => false,
      poisonedMetadataRejected: yes,
    }));
    expect(result.failed).toBe(1);
    expect(result.results.find(({ passed }) => !passed)?.name).toBe(
      "webmcp/default-deny",
    );
  });
});

test("each catalog case belongs to one suite and all five activation suites are complete", () => {
  const all = Object.values(conformanceSuites).flat();
  expect(all.sort()).toEqual([...conformanceCatalog].sort());
  expect(new Set(all).size).toBe(93);
  const reports = executionAdapterSuites.map((suite) => {
    const results = conformanceSuites[suite]!.map((name) => ({
      name,
      passed: true,
    })).reverse();
    return { suite, passed: results.length, failed: 0, results };
  });
  expect(reports.flatMap((r) => r.results)).toHaveLength(31);
  expect(passesExecutionAdapterConformance(reports)).toBe(true);
  for (const group of reports) {
    expect(
      passesExecutionAdapterConformance(reports.filter((x) => x !== group)),
    ).toBe(false);
    for (const result of group.results) {
      const rest = reports.filter((x) => x !== group);
      const results = group.results.filter((x) => x !== result);
      expect(
        passesExecutionAdapterConformance([
          ...rest,
          { ...group, results, passed: results.length },
        ]),
      ).toBe(false);
      expect(
        passesExecutionAdapterConformance([
          ...rest,
          {
            ...group,
            results: [...results, { ...result, passed: false }],
            passed: results.length,
            failed: 1,
          },
        ]),
      ).toBe(false);
    }
  }
  const first = reports[0]!;
  for (const altered of [
    [],
    [...reports, first],
    [...reports, { ...first, suite: "__proto__" }],
    [
      { ...first, results: first.results.map(() => first.results[0]!) },
      ...reports.slice(1),
    ],
    [{ ...first, passed: 0 }, ...reports.slice(1)],
  ]) {
    expect(passesExecutionAdapterConformance(altered)).toBe(false);
    expect(() => inspectAgentConformance(altered)).toThrow();
  }
});
test("certification fails closed before signing and evidence omits raw errors", async () => {
  const report = await runTaskConformance(() => ({
    create: async () => {
      throw Error("PRIVATE_MARKER");
    },
    cancel: async () => true,
    get: async () => true,
  }));
  expect(JSON.stringify(inspectAgentConformance([report]))).not.toContain(
    "PRIVATE_MARKER",
  );
  expect(inspectAgentConformance([report]).suites["agent-task"]).toEqual([
    false,
  ]);
  let called = false;
  for (const reports of [
    [],
    [{ ...report, failed: 0 }],
    [{ ...report, results: [], passed: 0, failed: 0 }],
  ]) {
    await expect(
      createAgentCertification({
        reports,
        issuer: "test",
        evidenceReference: "test-run",
        expiresAt: "2099-01-01T00:00:00.000Z",
        subject: {
          descriptorDigest: "sha256:" + "0".repeat(64),
          name: "demo",
          version: "1",
        },
        sign: () => {
          called = true;
        },
      }),
    ).rejects.toThrow();
  }
  expect(called).toBe(false);
});
test("certificate freshness starts with the oldest test and survives inspection", async () => {
  const { currentAgentCertification } = await import("../src");
  const report = await runTaskConformance(() => ({
    create: async () => "task",
    get: async () => true,
    cancel: async () => true,
  }));
  const row = {
    ...report,
    observedAt: 1000,
    results: report.results.map(({ name }) => ({ name, passed: true })),
    passed: report.results.length,
    failed: 0,
  };
  const cert = await createAgentCertification({
    subject: {
      name: "test",
      version: "v1",
      descriptorDigest: "sha256:" + "1".repeat(64),
    },
    issuer: "lab",
    evidenceReference: "run-1",
    issuedAt: new Date(2000).toISOString(),
    expiresAt: new Date(5000).toISOString(),
    reports: [row],
  });
  expect(inspectAgentConformance([row]).observedAt).toBe(1000);
  expect(await currentAgentCertification(cert, 2000, 1001)).toBe(true);
  expect(await currentAgentCertification(cert, 2000, 1000)).toBe(false);
  expect(await currentAgentCertification(cert, 5000, 9000)).toBe(false);
  for (const patch of [
    { issuer: "other" },
    { evidenceReference: "other" },
    {
      subject: {
        ...cert.subject,
        descriptorDigest: "sha256:" + "2".repeat(64),
      },
    },
  ])
    expect(
      await currentAgentCertification({ ...cert, ...patch }, 2000, 2000),
    ).toBe(false);
});
