{{- define "zero.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "zero.fullname" -}}
{{- if contains .Chart.Name .Release.Name -}}
{{- .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name .Chart.Name | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}

{{- define "zero.labels" -}}
app.kubernetes.io/name: {{ include "zero.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{- end -}}

{{- define "zero.selectorLabels" -}}
app.kubernetes.io/name: {{ include "zero.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{- define "zero.serviceAccountName" -}}
{{- if .Values.serviceAccount.create -}}
{{- default (include "zero.fullname" .) .Values.serviceAccount.name -}}
{{- else -}}
{{- default "default" .Values.serviceAccount.name -}}
{{- end -}}
{{- end -}}

{{- define "zero.image" -}}
{{- if .Values.image.digest -}}
{{- printf "%s@%s" .Values.image.repository .Values.image.digest -}}
{{- else -}}
{{- printf "%s:%s" .Values.image.repository (default (printf "v%s" .Chart.AppVersion) .Values.image.tag) -}}
{{- end -}}
{{- end -}}

{{- define "zero.allowedHosts" -}}
{{- $extra := default .Values.ingress.host .Values.allowedHosts -}}
{{- if $extra -}}
{{- printf "localhost,127.0.0.1,%s" $extra -}}
{{- else -}}
localhost,127.0.0.1
{{- end -}}
{{- end -}}

{{- define "zero.publicUrl" -}}
{{- if .Values.publicUrl -}}
{{- .Values.publicUrl -}}
{{- else if .Values.ingress.host -}}
{{- printf "https://%s" .Values.ingress.host -}}
{{- end -}}
{{- end -}}

{{- define "zero.secretName" -}}
{{- if .Values.secrets.existingSecret -}}
{{- .Values.secrets.existingSecret -}}
{{- else if .Values.secrets.accessToken -}}
{{- include "zero.fullname" . -}}
{{- end -}}
{{- end -}}

{{/* Refuse an install that would start replicas which cannot work together. */}}
{{- define "zero.haChecks" -}}
{{- if hasKey .Values "replicaCount" -}}
{{- if and (gt (int .Values.replicaCount) 1) (not .Values.highAvailability.enabled) -}}{{- fail "replicaCount above 1 needs a shared database: set highAvailability.enabled=true and highAvailability.databaseSecret.name (a Secret holding the PostgreSQL URL). Without it each replica keeps its own SQLite volume, so sign-in and data would differ per replica." -}}{{- end -}}
{{- if and .Values.highAvailability.enabled (lt (int .Values.replicaCount) 2) -}}{{- fail "With highAvailability.enabled, replicaCount must be at least 2 (or leave it unset and use highAvailability.replicas)." -}}{{- end -}}
{{- end -}}
{{- if .Values.highAvailability.enabled -}}
{{- $ha := .Values.highAvailability -}}
{{- if not $ha.databaseSecret.name -}}{{- fail "highAvailability.databaseSecret.name is required: a Secret with the PostgreSQL URL, as a file" -}}{{- end -}}
{{- if not $ha.licenseSecret.name -}}{{- fail "highAvailability.licenseSecret.name is required: a Secret with the enterprise license file" -}}{{- end -}}
{{- if and (not (include "zero.secretName" .)) (not .Values.team.config) -}}{{- fail "Replicas need one shared sign-in. Set secrets.existingSecret with ZERO_ACCESS_TOKEN, or set team.config. Without it each replica would generate its own access token." -}}{{- end -}}
{{- if lt (int .Values.terminationGracePeriodSeconds) (add (int $ha.preStopSeconds) (int (default 20 .Values.shutdownTimeoutSeconds)) 10) -}}{{- fail "terminationGracePeriodSeconds must be at least highAvailability.preStopSeconds + the drain deadline (shutdownTimeoutSeconds, default 20) + 10, so the drain can finish." -}}{{- end -}}
{{- if and .Values.networkPolicy.enabled (not $ha.databaseCIDRs) -}}{{- fail "highAvailability.databaseCIDRs is required while networkPolicy is enabled: the replicas must reach the database." -}}{{- end -}}
{{- end -}}
{{- end -}}

{{/* One replica, unless highAvailability is on. replicaCount, when set, overrides highAvailability.replicas. */}}
{{- define "zero.replicas" -}}
{{- if .Values.highAvailability.enabled -}}
{{- if hasKey .Values "replicaCount" -}}{{ int .Values.replicaCount }}{{- else -}}{{ .Values.highAvailability.replicas }}{{- end -}}
{{- else -}}1{{- end -}}
{{- end -}}
