---
title: Java fix verification
description: Explicit Maven/JDK verification with a pinned container image, offline checks and optional short-lived artifact credentials.
---

```bash
0security findings fix <finding-id> --repo ./project --sandbox-profile java
```

This runs the repository's build scripts in a container. The profile uses official Maven 3.9.11 with Eclipse Temurin 21, pinned by digest (`docker.io/library/maven@sha256:6fdc855a6ed81d288ca7ca37ac6ff5e9308b612485c0801d70b25a858c83d237`, Linux amd64 and arm64):

1. Setup, online, in a fresh disposable cache: `mvn -B -ntp -Dmaven.repo.local=/cache/m2 dependency:go-offline verify`. The `verify` is intentional: `go-offline` alone misses dynamically loaded artifacts such as the Surefire JUnit provider.
2. A canary checks that the test container has only loopback networking.
3. Test, offline: `mvn -o -B -ntp -Dmaven.repo.local=/cache/m2 verify`.

Select modules or another command with `--test`:

```bash
--test 'mvn -o -B -ntp -Dmaven.repo.local=/cache/m2 -pl api -am verify'
```

For another JDK or Gradle, use `--sandbox docker --sandbox-image <digest-pinned-image> --sandbox-setup <command> --test <command>`.

Setup alone does not verify a fix. Missing plugins offline, failing tests, no Docker daemon or a failed network canary leave the fix unverified. Add a trusted `--sandbox-setup` if your project needs other preparation.

Qualified on Colima/Docker Linux arm64 only. Linux amd64 and live private artifact registries are not qualified.

## Private Maven artifacts

Issue an expiring, artifact-read-only credential. Put its Maven `<servers>` and mirror configuration in a settings file outside the repository, owned and readable only by you (regular file, no symlink, at most 64 KiB):

```bash
chmod 600 /secure/temporary-maven-settings.xml
0security findings fix <finding-id> --repo ./project --sandbox-profile java \
  --sandbox-maven-settings /secure/temporary-maven-settings.xml
```

- The default setup command adds `-s /run/secrets/maven-settings.xml`. With a custom `--sandbox-setup`, add that argument yourself.
- A temporary copy is mounted read-only at that path for online setup only, then removed. The model and the offline test container get no settings mount.
- The PR records the setup command and exit status, not its output.
- No Docker socket, host Maven settings directory, SSH agent or home-directory mount is supplied.
- Revoke the credential and delete the original file when done. Never put secrets in `--test`, `--sandbox-setup` or model prompts.

Warning: setup runs the repository's build code and plugins. They can read the mounted credential, send it elsewhere while networking is on, or write it into the cache. Use this only for trusted build definitions with short-lived credentials.

The decision record is in [the repository](https://github.com/0sec-labs/0security/blob/main/docs/decisions/java-verification.md).
