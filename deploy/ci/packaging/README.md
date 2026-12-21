# Packaged CI integrations

Bitbucket Pipelines has no packaged image: use the plain template `deploy/ci/bitbucket-pipelines.yml`, which installs a pinned release and runs the shared scan and publish scripts. Keep `BITBUCKET_TOKEN` in a deployment variable available only to the publish step and the model key only in the scan step. Configure trusted pipeline definitions and deployment permissions so an untrusted PR cannot rewrite the publisher.

## Jenkins library

Export the standard Jenkins library structure:

```sh
sh deploy/ci/packaging/package-jenkins-library.sh /tmp/0security-jenkins-0.49.0
```

The command also writes a `.tar.gz` package and `.tar.gz.sha256` sidecar beside the output directory for release publication. The output contains `vars/zeroSecurity.groovy` and `resources/0security/`. Mirror that directory into an internal SCM repository, configure it as a trusted external Jenkins Shared Library named `0security`, pin its revision and disallow overriding that revision. `ci/jenkins-library/Jenkinsfile` is the test/adoption pipeline. Put this pipeline definition in trusted SCM, not the scanned PR. The library uses `libraryResource`, documented in [Jenkins Shared Libraries](https://www.jenkins.io/doc/book/pipeline/shared-libraries/), to load the installer and canonical scan/publish scripts.

The scanner and publisher require distinct labels **and distinct physical Jenkins nodes**. Use ephemeral scan nodes; publisher nodes must have no untrusted jobs. Only the scan gets the model credential; only the publisher gets the Bitbucket credential. Stash/unstash transfers the three fixed report files. The publisher performs no checkout, uses a fresh workspace and deletes it afterward. Jenkins permissions, agent isolation and trusted Pipeline provenance are prerequisites, not properties a library can enforce across a compromised controller.

Both nodes need curl and Node.js 24 or newer with npm: from the release after v0.49.0 the packaged installer adds 0security with npm.

The one-step call is:

```groovy
zeroSecurity scanLabel: 'ephemeral-scan', publishLabel: 'trusted-publish',
  modelCredential: 'openai-api-key', bitbucketCredential: 'bitbucket-token',
  repo: 'PROJECT/repo', bitbucketUrl: 'https://bitbucket.example.com'
```

Options: `version` (pinned release, default package version), `baseBranch` (default `CHANGE_TARGET`), `budget` (default `3`), `failOn` (default `high`), `target` (default `.`), `prepassOnly` (installed scanners only, no model), `platform` (`bitbucket-dc` default or `bitbucket-cloud`). Do not attach the Bitbucket credential globally to a scan node.

The existing `deploy/ci/azure-pipelines.yml` already satisfies the Azure **template** acceptance criterion; an Azure Marketplace extension is outside #453's stated criteria.

## Qualification status

Local automated tests run the wrapper shell against real temporary git histories, verify credential separation and artifact rejection, export the actual Jenkins library and check its resource identity. The Groovy harness (`pnpm test:ci-jenkins-groovy`) runs the shared-library control flow with Jenkins steps supplied by a harness. `pnpm test:ci-jenkins-controller` runs `deploy/ci/Jenkinsfile` and this library, exported by the script above, unchanged on a real Jenkins LTS controller in Docker with two agents on separate nodes. In that test a local copy of the pinned release, a stand-in `0security` and a fake Bitbucket Data Center Code Insights server replace GitHub, the CLI and Bitbucket. Both run in the `Jenkins recipes` job of the Main workflow. A live Jenkins pipeline against a live Bitbucket, live Bitbucket/Azure pipelines and release-artifact publication remain explicit release qualification steps. Record the image digest, CLI checksum, server version and test-run links before claiming those integrations are qualified.
