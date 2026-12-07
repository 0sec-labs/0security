---
title: Java fix verification
description: Explicit Maven/JDK verification with a pinned container image, offline checks and optional short-lived artifact credentials.
---

```bash
0security findings fix <finding-id> --repo ./project --sandbox-profile java
```

Runs in a container (Maven 3.9.11, Temurin 21, digest-pinned): online `dependency:go-offline verify`, a loopback-only network canary, then an offline `mvn -o verify`.

Any failure or a missing Docker daemon leaves the fix unverified. Qualified on Colima/Docker Linux arm64 only.

Other modules, JDKs or Gradle: `--sandbox-image`, `--sandbox-setup` and `--test` in the [CLI reference](/commands/).

## Private Maven artifacts

```bash
chmod 600 /secure/temporary-maven-settings.xml
0security findings fix <finding-id> --repo ./project --sandbox-profile java \
  --sandbox-maven-settings /secure/temporary-maven-settings.xml
```

- Use an expiring, read-only credential in a regular file (no symlink, owner-only, at most 64 KiB) outside the repository.
- A custom `--sandbox-setup` must add `-s /run/secrets/maven-settings.xml` itself.
- The file is mounted read-only for online setup only, never for the model or offline tests.
- Never put secrets in `--test`, `--sandbox-setup` or prompts. Revoke the credential afterwards.

Warning: setup runs the repository's build code, which can read the credential and send it out. Use only trusted builds.

Decision record: [java-verification.md](https://github.com/0sec-labs/0security/blob/main/docs/decisions/java-verification.md).
