# A throwaway Jenkins controller for scripts/ci-jenkins-controller.e2e.mjs. The test builds it from a temporary folder
# that holds this file, plugins.txt, casc.yaml, the two stand-ins and the fixtures it generates.
# Same Jenkins LTS as deploy/ci/test-env/docker-compose.yml, pinned by digest (multi-platform: amd64 and arm64).
FROM jenkins/jenkins:2.580.2-lts-jdk21@sha256:74401de6a6f92e1afe1b02d1c8e3d0c33f263bfb5275dd8813f9150355f2367b
# Plugins first, so the slow download stays in the build cache between runs.
COPY --chown=jenkins:jenkins plugins.txt /usr/share/jenkins/ref/plugins.txt
RUN jenkins-plugin-cli --latest false --plugin-file /usr/share/jenkins/ref/plugins.txt
USER root
# curl resolves to the offline stand-in first; the real one stays at /usr/bin/curl.
COPY offline-curl.sh /usr/local/bin/curl
RUN chmod 755 /usr/local/bin/curl
USER jenkins
COPY --chown=jenkins:jenkins casc.yaml /usr/share/jenkins/ref/casc.yaml
COPY --chown=jenkins:jenkins jobs /usr/share/jenkins/ref/jobs
COPY --chown=jenkins:jenkins fixtures /fixtures
ENV CASC_JENKINS_CONFIG=/usr/share/jenkins/ref/casc.yaml
# No setup wizard, no CSRF crumbs for the test's API calls, and git may check out the local fixture repositories.
ENV JAVA_OPTS="-Djenkins.install.runSetupWizard=false -Dhudson.security.csrf.GlobalCrumbIssuerConfiguration.DISABLE_CSRF_PROTECTION=true -Dhudson.plugins.git.GitSCM.ALLOW_LOCAL_CHECKOUT=true"
