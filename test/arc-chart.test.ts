import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseAllDocuments } from "yaml";
import { resolveControllerIdentity } from "../scripts/arc-controller-identity.mjs";

const root = new URL("..", import.meta.url).pathname;
const chartSource = join(root, "charts", "steward-run-arc");
const fixture = join(root, "test", "fixtures", "arc-values.yaml");
const caFixture = join(root, "test", "fixtures", "arc-ca-values.yaml");

test("customer chart installs a digest-pinned ARC scale set without owning the controller", () => {
  const work = mkdtempSync(join(tmpdir(), "steward-run-arc-test-"));
  const chart = join(work, "chart");
  try {
    cpSync(chartSource, chart, { recursive: true });
    const env = {
      ...process.env,
      HELM_CACHE_HOME: join(work, "cache"),
      HELM_CONFIG_HOME: join(work, "config"),
      HELM_DATA_HOME: join(work, "data"),
      HELM_REGISTRY_CONFIG: join(work, "registry", "config.json"),
      HELM_REPOSITORY_CACHE: join(work, "repository-cache"),
    };
    const helm = (...args: string[]) => execFileSync("helm", args, { encoding: "utf8", env });
    const template = (...args: string[]) => helm("template", ...args, "--kube-version", "1.34.0");
    helm("lint", chart, "--strict", "--values", fixture);
    helm("package", chart, "--destination", work);
    const packagedEntries = execFileSync(
      "tar",
      ["-tzf", join(work, "steward-run-arc-0.8.12.tgz")],
      { encoding: "utf8" },
    );
    assert.match(
      packagedEntries,
      /steward-run-arc\/charts\/gha-runner-scale-set\/Chart\.yaml/u,
    );
    const rendered = template("steward-run", chart, "--namespace", "arc-runners", "--values", fixture);
    for (const version of ["1.32.0", "1.33.0", "1.34.0", "1.35.0", "1.36.0"]) {
      assert.match(helm("template", "steward-run", chart, "--namespace", "arc-runners", "--values", fixture, "--kube-version", version), /kind: AutoscalingRunnerSet/u);
    }
    for (const version of ["1.31.0", "1.37.0"]) {
      assert.throws(
        () => helm("template", "steward-run", chart, "--namespace", "arc-runners", "--values", fixture, "--kube-version", version),
        /kubeVersion|incompatible/u,
      );
    }
    const objects = parseAllDocuments(rendered).map((doc) => doc.toJSON()).filter(Boolean) as Record<string, any>[];
    const scaleSet = objects.find((object) => object.kind === "AutoscalingRunnerSet");
    assert.ok(scaleSet, "must render a real upstream ARC scale set");
    assert.equal(
      createHash("sha256").update(rendered).digest("hex"),
      "486c2c20d894b13e8ea303f79179e44ca6a3dc3e59c894a212c9895c54682aa4",
      "an unset runnerGroup must preserve the existing rendered manifest byte-for-byte",
    );
    assert.equal(scaleSet.spec.runnerGroup, undefined);
    const runnerGroupRendered = template(
      "steward-run",
      chart,
      "--namespace",
      "arc-runners",
      "--values",
      fixture,
      "--set-string",
      "gha-runner-scale-set.runnerGroup=governed-runners",
    );
    const runnerGroupObjects = parseAllDocuments(runnerGroupRendered).map((doc) => doc.toJSON()).filter(Boolean) as Record<string, any>[];
    const expectedRunnerGroupObjects = structuredClone(objects);
    const expectedRunnerGroupScaleSet = expectedRunnerGroupObjects.find((object) => object.kind === "AutoscalingRunnerSet");
    assert.ok(expectedRunnerGroupScaleSet);
    expectedRunnerGroupScaleSet.metadata.annotations["actions.github.com/values-hash"] = "48e752325a19e9c15d6a0b85c2fb4678d94a946325e76d9ebf44458bbfd1924";
    expectedRunnerGroupScaleSet.spec.runnerGroup = "governed-runners";
    assert.deepEqual(runnerGroupObjects, expectedRunnerGroupObjects);
    assert.equal(scaleSet.spec.githubConfigUrl, "https://github.com/customer/example");
    assert.equal(scaleSet.spec.githubConfigSecret, "steward-run-github-app");
    assert.equal(scaleSet.spec.minRunners, 0);
    assert.equal(scaleSet.spec.maxRunners, 5);
    assert.equal(scaleSet.spec.containerMode?.type, undefined);
    assert.deepEqual(scaleSet.spec.runnerScaleSetLabels, ["steward-run"]);
    const managerBinding = objects.find((object) => object.kind === "RoleBinding" && object.metadata?.name === "steward-run-gha-rs-manager");
    const derivedController = resolveControllerIdentity({ namespace: "arc-system", releaseName: "arc" });
    assert.deepEqual(managerBinding?.subjects, [{
      kind: "ServiceAccount",
      name: derivedController.serviceAccountName,
      namespace: derivedController.namespace,
    }]);
    const pod = scaleSet.spec.template.spec;
    const runnerImageFrom = (manifest: string) => parseAllDocuments(manifest)
      .map((doc) => doc.toJSON())
      .filter(Boolean)
      .find((object: any) => object.kind === "AutoscalingRunnerSet")
      ?.spec.template.spec.containers[0].image;
    assert.equal(pod.containers[0].name, "runner");
    assert.equal(pod.nodeSelector, undefined);
    assert.equal(pod.affinity, undefined);
    assert.equal(pod.automountServiceAccountToken, false);
    assert.equal(pod.securityContext.runAsNonRoot, true);
    assert.equal(pod.securityContext.runAsUser, 1001);
    assert.equal(pod.securityContext.runAsGroup, 1001);
    assert.equal(pod.securityContext.fsGroup, 1001);
    assert.equal(pod.securityContext.fsGroupChangePolicy, "OnRootMismatch");
    assert.deepEqual(pod.securityContext.seccompProfile, { type: "RuntimeDefault" });
    assert.equal(
      pod.containers[0].image,
      "registry.example/steward-run@sha256:b818f4eda4cb3610c7efbe9ec93c432155bb44af676e8443aa06139b98b5ad32",
    );
    assert.equal(pod.containers[0].securityContext.allowPrivilegeEscalation, false);
    assert.deepEqual(pod.containers[0].securityContext.capabilities.drop, ["ALL"]);
    assert.equal(pod.containers[0].securityContext.capabilities.add, undefined);
    assert.deepEqual(pod.imagePullSecrets, [{ name: "customer-registry" }]);
    const caRendered = template("steward-run", chart, "--namespace", "arc-runners", "--values", caFixture);
    const caObjects = parseAllDocuments(caRendered).map((doc) => doc.toJSON()).filter(Boolean) as Record<string, any>[];
    const caPod = caObjects.find((object) => object.kind === "AutoscalingRunnerSet")?.spec.template.spec;
    assert.deepEqual(caPod.volumes.find((volume: any) => volume.name === "steward-run-trust-bundle")?.configMap, {
      name: "steward-run-ca",
      items: [{ key: "ca.crt", path: "ca.crt" }],
    });
    assert.deepEqual(caPod.containers[0].volumeMounts, [{ name: "steward-run-trust-bundle", mountPath: "/etc/steward-run/trust", readOnly: true }]);
    assert.deepEqual(caPod.containers[0].env, [{ name: "NODE_EXTRA_CA_CERTS", value: "/etc/steward-run/trust/ca.crt" }]);
    assert.equal(pod.volumes, undefined);
    assert.equal(pod.containers[0].env, undefined);
    assert.ok(objects.some((object) => object.kind === "ServiceAccount"));
    assert.ok(objects.some((object) => object.kind === "Role"));
    assert.ok(!objects.some((object) => object.kind === "Deployment" || object.kind === "CustomResourceDefinition"));
    assert.ok(!objects.some((object) => object.kind === "Secret" && object.data?.github_app_private_key));
    assert.throws(() => template("steward-run", chart, "--namespace", "arc-runners"), /githubConfigUrl|image|githubConfigSecret/u);
    const unsafeOverlay = join(work, "unsafe-overlay.yaml");
    writeFileSync(unsafeOverlay, `gha-runner-scale-set:\n  githubConfigUrl: https://github.com/customer/example\n  githubConfigSecret: steward-run-github-app\n  controllerServiceAccount:\n    namespace: arc-system\n    name: arc-gha-rs-controller\n  template:\n    spec:\n      containers:\n        - name: runner\n          image: registry.example/steward-run@sha256:${"b".repeat(64)}\n`);
    assert.throws(
      () => template("steward-run", chart, "--namespace", "arc-runners", "--values", unsafeOverlay),
      /command|securityContext|resources|imagePullPolicy/u,
    );
    assert.throws(
      () => template("steward-run", chart, "--namespace", "arc-runners", "--values", fixture, "--set", "gha-runner-scale-set.template.spec.containers[0].image=registry.example/steward-run:latest"),
      /sha256|digest/u,
    );
    const repositoryImageArgs = [
      "--set-string",
      "gha-runner-scale-set.template.spec.containers[0].image=",
      "--set-string",
      "image.repository=registry.example/steward-run",
    ];
    const digest = `sha256:${"c".repeat(64)}`;
    const repositoryDigestRendered = template(
      "steward-run",
      chart,
      "--namespace",
      "arc-runners",
      "--values",
      fixture,
      ...repositoryImageArgs,
      "--set-string",
      `image.digest=${digest}`,
    );
    assert.equal(
      runnerImageFrom(repositoryDigestRendered),
      `registry.example/steward-run@${digest}`,
    );
    const repositoryTagRendered = template(
      "steward-run",
      chart,
      "--namespace",
      "arc-runners",
      "--values",
      fixture,
      ...repositoryImageArgs,
      "--set",
      "image.requireDigest=false",
      "--set-string",
      "image.tag=release-20261025",
    );
    assert.equal(
      runnerImageFrom(repositoryTagRendered),
      "registry.example/steward-run:release-20261025",
    );
    assert.throws(
      () => template(
        "steward-run",
        chart,
        "--namespace",
        "arc-runners",
        "--values",
        fixture,
        ...repositoryImageArgs,
      ),
      /image\.digest must be an exact lowercase sha256 OCI digest/u,
    );
    assert.throws(
      () => template(
        "steward-run",
        chart,
        "--namespace",
        "arc-runners",
        "--values",
        fixture,
        ...repositoryImageArgs,
        "--set",
        "image.requireDigest=false",
      ),
      /image\.tag must be an exact non-sentinel tag/u,
    );
    assert.throws(
      () => template(
        "steward-run",
        chart,
        "--namespace",
        "arc-runners",
        "--values",
        fixture,
        ...repositoryImageArgs,
        "--set",
        "image.requireDigest=false",
        "--set-string",
        "image.tag=latest",
      ),
      /image\.tag must be an exact non-sentinel tag/u,
    );
    assert.throws(
      () => template(
        "steward-run",
        chart,
        "--namespace",
        "arc-runners",
        "--values",
        fixture,
        "--set-string",
        "image.repository=registry.example/steward-run",
        "--set-string",
        `image.digest=${digest}`,
      ),
      /image\.repository cannot be set with gha-runner-scale-set\.template\.spec\.containers\[0\]\.image/u,
    );
    assert.throws(
      () => template("steward-run", chart, "--namespace", "arc-runners", "--values", fixture, "--set", `gha-runner-scale-set.template.spec.containers[0].image=registry.example/steward-run@sha256:${"0".repeat(64)}`),
      /gha-runner-scale-set\.template\.spec\.containers\[0\]\.image|Must not validate/u,
    );
    assert.throws(
      () => template("steward-run", chart, "--namespace", "arc-runners", "--values", fixture, "--skip-schema-validation", "--set", `gha-runner-scale-set.template.spec.containers[0].image=registry.example/steward-run@sha256:${"0".repeat(64)}`),
      /gha-runner-scale-set\.template\.spec\.containers\[0\]\.image must be a released immutable digest/u,
    );
    assert.throws(
      () => template("steward-run", chart, "--namespace", "arc-runners", "--values", fixture, "--set", "gha-runner-scale-set.githubConfigUrl=https://git.example.com/customer/example"),
      /githubConfigUrl/u,
    );
    for (const enterpriseUrl of [
      "https://github.com/enterprises/customer",
      "https://github.com/Enterprises/customer",
    ]) {
      assert.throws(
        () => template(
          "steward-run",
          chart,
          "--namespace",
          "arc-runners",
          "--values",
          fixture,
          "--set",
          `gha-runner-scale-set.githubConfigUrl=${enterpriseUrl}`,
        ),
        /githubConfigUrl|Must not validate/u,
      );
    }
    assert.throws(
      () => template("steward-run", chart, "--namespace", "arc-runners", "--values", fixture, "--set", "gha-runner-scale-set.controllerServiceAccount.name="),
      /controllerServiceAccount\.name/u,
    );
    assert.throws(
      () => template("steward-run", chart, "--namespace", "arc-runners", "--values", fixture, "--set", "gha-runner-scale-set.template.spec.securityContext.runAsNonRoot=false"),
      /runAsNonRoot|Must validate/u,
    );
    assert.throws(
      () => template("steward-run", chart, "--namespace", "arc-runners", "--values", fixture, "--set", "gha-runner-scale-set.template.spec.securityContext.runAsUser=0"),
      /runAsUser|minimum/u,
    );
    assert.throws(
      () => template("steward-run", chart, "--namespace", "arc-runners", "--values", fixture, "--set", "gha-runner-scale-set.template.spec.securityContext.runAsGroup=0"),
      /runAsGroup|minimum/u,
    );
    assert.throws(
      () => template("steward-run", chart, "--namespace", "arc-runners", "--values", fixture, "--set", "gha-runner-scale-set.template.spec.securityContext.fsGroup=0"),
      /fsGroup|minimum/u,
    );
    assert.throws(
      () => template("steward-run", chart, "--namespace", "arc-runners", "--values", fixture, "--set", "gha-runner-scale-set.template.spec.securityContext.supplementalGroups[0]=0"),
      /supplementalGroups|minimum/u,
    );
    assert.throws(
      () => template("steward-run", chart, "--namespace", "arc-runners", "--values", fixture, "--set", "gha-runner-scale-set.template.spec.containers[0].securityContext.runAsNonRoot=false"),
      /runAsNonRoot|Must validate/u,
    );
    assert.throws(
      () => template("steward-run", chart, "--namespace", "arc-runners", "--values", fixture, "--set", "gha-runner-scale-set.template.spec.containers[0].securityContext.runAsUser=0"),
      /runAsUser|minimum/u,
    );
    assert.throws(
      () => template("steward-run", chart, "--namespace", "arc-runners", "--values", fixture, "--set", "gha-runner-scale-set.template.spec.containers[0].securityContext.runAsGroup=0"),
      /runAsGroup|minimum/u,
    );
    assert.throws(
      () => template("steward-run", chart, "--namespace", "arc-runners", "--values", fixture, "--set", "gha-runner-scale-set.template.spec.containers[0].securityContext.capabilities.add[0]=NET_ADMIN"),
      /capabilities|Must not validate/u,
    );
    assert.throws(
      () => template(
        "steward-run",
        chart,
        "--namespace",
        "arc-runners",
        "--values",
        fixture,
        "--set-string",
        "gha-runner-scale-set.template.metadata.annotations.container\\.apparmor\\.security\\.beta\\.kubernetes\\.io/runner=unconfined",
      ),
      /metadata|Additional property/u,
    );
    assert.throws(
      () => template(
        "steward-run",
        chart,
        "--namespace",
        "arc-runners",
        "--values",
        fixture,
        "--set",
        "gha-runner-scale-set.listenerTemplate.spec.hostNetwork=true",
        "--set",
        "gha-runner-scale-set.listenerTemplate.spec.containers[0].name=listener",
        "--set",
        "gha-runner-scale-set.listenerTemplate.spec.containers[0].securityContext.privileged=true",
        "--set",
        "gha-runner-scale-set.listenerTemplate.spec.volumes[0].name=host-root",
        "--set",
        "gha-runner-scale-set.listenerTemplate.spec.volumes[0].hostPath.path=/",
      ),
      /listenerTemplate|Additional property/u,
    );
    assert.throws(
      () => template(
        "steward-run",
        chart,
        "--namespace",
        "arc-runners",
        "--values",
        fixture,
        "--set",
        "gha-runner-scale-set.namespaceOverride=kube-system",
      ),
      /namespaceOverride|Additional property/u,
    );
    for (const overrides of [
      ["initContainers[0].name=privileged-init"],
      ["ephemeralContainers[0].name=debugger"],
      ["hostNetwork=true"],
      ["hostPID=true"],
      ["hostIPC=true"],
      ["shareProcessNamespace=true"],
      ["nodeName=worker-1"],
      ["serviceAccountName=runner-admin"],
      ["automountServiceAccountToken=true"],
      ["securityContext.seccompProfile.type=Unconfined"],
      [
        "volumes[0].name=host-root",
        "volumes[0].hostPath.path=/",
      ],
      [
        "volumes[0].name=service-account-token",
        "volumes[0].projected.sources[0].serviceAccountToken.path=token",
      ],
      [
        "containers[0].ports[0].containerPort=8080",
        "containers[0].ports[0].hostPort=80",
      ],
      ["containers[0].securityContext.seccompProfile.type=Unconfined"],
      ["containers[0].securityContext.procMount=Unmasked"],
      ["containers[0].securityContext.appArmorProfile.type=Unconfined"],
      ["containers[0].securityContext.seLinuxOptions.type=spc_t"],
    ] as const) {
      const setArguments = overrides.flatMap((override) => [
        "--set",
        `gha-runner-scale-set.template.spec.${override}`,
      ]);
      assert.throws(
        () => template(
          "steward-run",
          chart,
          "--namespace",
          "arc-runners",
          "--values",
          fixture,
          ...setArguments,
        ),
        /values don't meet the specifications of the schema/u,
      );
    }
    assert.throws(
      () => template("steward-run", chart, "--namespace", "arc-runners", "--values", caFixture, "--set", "gha-runner-scale-set.template.spec.volumes[0].configMap.name="),
      /configMap\.name|valid non-empty ConfigMap name/u,
    );
    assert.throws(
      () => template("steward-run", chart, "--namespace", "arc-runners", "--values", caFixture, "--set", "gha-runner-scale-set.template.spec.containers[0].env=null"),
      /containers(?:\.|\/)0(?:\.|\/)env|requires exactly one ConfigMap volume, runner mount, and NODE_EXTRA_CA_CERTS entry/u,
    );
    const overridden = template(
      "steward-run",
      chart,
      "--namespace",
      "arc-runners",
      "--values",
      fixture,
      "--set",
      "gha-runner-scale-set.controllerServiceAccount.namespace=customer-controllers",
      "--set",
      "gha-runner-scale-set.controllerServiceAccount.name=customer-controller-sa",
    );
    const overrideBinding = parseAllDocuments(overridden)
      .map((doc) => doc.toJSON())
      .filter(Boolean)
      .find((object: any) => object.kind === "RoleBinding" && object.metadata?.name === "steward-run-gha-rs-manager");
    assert.deepEqual(overrideBinding?.subjects, [{
      kind: "ServiceAccount",
      name: "customer-controller-sa",
      namespace: "customer-controllers",
    }]);
    const metadata = readFileSync(join(chart, "Chart.yaml"), "utf8");
    const schema = readFileSync(join(chart, "values.schema.json"), "utf8");
    const parsedSchema = JSON.parse(schema);
    const artifactHubRepository = readFileSync(join(chart, "artifacthub-repo.yml"), "utf8");
    assert.match(metadata, /type: application/u);
    assert.match(metadata, /version: 0\.14\.2/u);
    assert.match(metadata, /home: https:\/\/github\.com\/apelogic-ai\/steward-run/u);
    assert.match(metadata, /name: HyperShell[\s\S]*?url: https:\/\/hypershell\.ai/u);
    assert.match(metadata, /artifacthub\.io\/license: MIT/u);
    assert.match(metadata, /artifacthub\.io\/links/u);
    assert.match(metadata, /icon: https:\/\/hypershell\.ai\/favicon\.png/u);
    assert.match(
      artifactHubRepository,
      /repositoryID: b580a641-1bdf-4ff1-ad22-8a64a6cc696a/u,
    );
    for (const field of ["configMap", "items", "env", "volumeMounts", "mountPath", "readOnly"]) {
      assert.ok(schema.includes(`\"${field}\"`), `trust-bundle schema: ${field}`);
    }
    assert.deepEqual(
      Object.keys(parsedSchema.properties.image.properties).sort(),
      ["digest", "repository", "requireDigest", "tag"],
    );
    assert.equal(parsedSchema.properties.image.additionalProperties, false);
    assert.equal(parsedSchema.properties.image.properties.requireDigest.default, true);
    assert.deepEqual(
      parsedSchema.properties["gha-runner-scale-set"].properties.runnerGroup,
      { type: "string", minLength: 1 },
    );
    assert.throws(
      () => template("steward-run", chart, "--namespace", "arc-runners", "--values", fixture, "--set-string", "gha-runner-scale-set.runnerGroup="),
      /runnerGroup|minLength/u,
    );
    assert.throws(
      () => template("steward-run", chart, "--namespace", "arc-runners", "--values", fixture, "--set", "gha-runner-scale-set.runnerGroup=true"),
      /runnerGroup|type/u,
    );

    const upstreamValues = execFileSync("tar", ["-xOf", join(chart, "charts", "gha-runner-scale-set-0.14.2.tgz"), "gha-runner-scale-set/values.yaml"], { encoding: "utf8" });
    for (const key of ["github_app_id", "github_app_installation_id", "github_app_private_key", "githubConfigSecret", "imagePullSecrets"]) {
      assert.ok(upstreamValues.includes(key) || (key === "imagePullSecrets" && upstreamValues.includes("template:")), `upstream ARC contract: ${key}`);
    }
    const guide = readFileSync(join(root, "docs", "installation.md"), "utf8");
    const action = readFileSync(join(root, "action.yml"), "utf8");
    for (const key of ["ConfigMap", "NODE_EXTRA_CA_CERTS", "ca.crt"]) {
      assert.ok(guide.includes(key), `inventory: ${key}`);
    }
    assert.match(action, /identity-exchange-url/u);
    assert.match(action, /identity-exchange-audience/u);
    assert.match(guide, /id-token: write/u);

    const kubeconfig = join(work, "kubeconfig");
    writeFileSync(kubeconfig, "apiVersion: v1\nkind: Config\nclusters:\n- name: fixture\n  cluster:\n    server: https://127.0.0.1:1\ncontexts:\n- name: fixture\n  context:\n    cluster: fixture\n    user: fixture\ncurrent-context: fixture\nusers:\n- name: fixture\n  user:\n    token: local-dry-run-fixture\n", { mode: 0o600 });
    const appId = join(work, "app-id.txt");
    const installationId = join(work, "installation-id.txt");
    const privateKey = join(work, "app.pem");
    writeFileSync(appId, "123456\n", { mode: 0o600 });
    writeFileSync(installationId, "654321\n", { mode: 0o600 });
    writeFileSync(privateKey, "test-key-version-one\n", { mode: 0o600 });
    const kubectl = (...args: string[]) => JSON.parse(execFileSync("kubectl", ["--kubeconfig", kubeconfig, "--context", "fixture", "-n", "arc-runners", ...args, "--dry-run=client", "-o=json"], { encoding: "utf8" })) as Record<string, any>;
    const appArgs = ["create", "secret", "generic", "steward-run-github-app", `--from-file=github_app_id=${appId}`, `--from-file=github_app_installation_id=${installationId}`, `--from-file=github_app_private_key=${privateKey}`];
    const createdApp = kubectl(...appArgs);
    assert.deepEqual(Object.keys(createdApp.data).sort(), ["github_app_id", "github_app_installation_id", "github_app_private_key"].sort());
    assert.equal(createdApp.kind, "Secret");
    assert.equal(createdApp.type ?? "Opaque", "Opaque");
    writeFileSync(privateKey, "test-key-version-two\n", { mode: 0o600 });
    const rotatedApp = kubectl(...appArgs);
    assert.notEqual(createdApp.data.github_app_private_key, rotatedApp.data.github_app_private_key);
    const ca = join(work, "ca.crt");
    writeFileSync(ca, "test-ca-version-one\n", { mode: 0o600 });
    const caArgs = ["create", "configmap", "steward-run-ca", `--from-file=ca.crt=${ca}`];
    const createdCa = kubectl(...caArgs);
    assert.deepEqual(Object.keys(createdCa.data), ["ca.crt"]);
    writeFileSync(ca, "test-ca-version-two\n", { mode: 0o600 });
    assert.notEqual(createdCa.data["ca.crt"], kubectl(...caArgs).data["ca.crt"]);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
