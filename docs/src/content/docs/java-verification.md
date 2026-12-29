---
title: Java fix verification
description: Verify Java projects in a pinned container with Maven and a JDK.
---

```bash
0security findings fix <finding-id> --repo ./project --sandbox-profile java
```

The pinned Maven 3.9.11 and Temurin 21 container resolves dependencies online, checks loopback isolation and runs `mvn -o verify`. Any failure or missing Docker leaves the fix unverified. Tested only on Colima/Docker Linux arm64. See [sandbox options](/commands/).

## Private Maven artifacts

```bash
chmod 600 /secure/temporary-maven-settings.xml
0security findings fix <finding-id> --repo ./project --sandbox-profile java \
  --sandbox-maven-settings /secure/temporary-maven-settings.xml
```

- Use an expiring read-only credential outside the repository (regular owner-only file, ≤64 KiB).
- A custom `--sandbox-setup` must add `-s /run/secrets/maven-settings.xml` itself.
- Only online setup mounts the file, read-only.
- Never put secrets in `--test`, `--sandbox-setup` or prompts. Revoke the credential afterwards.

:::caution[Use trusted builds only]
The repository’s build code runs during setup and can read and send the credential elsewhere.
:::

Decision record: [java-verification.md](https://github.com/0sec-labs/0security/blob/main/docs/decisions/java-verification.md).
