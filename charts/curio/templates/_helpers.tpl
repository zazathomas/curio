{{/* --reuse-values can omit the entire new section, even on first opt-in.
     Preserve explicit false (notably networkPolicy.enabled) for validation. */}}
{{- define "curio.inspectionWorker" -}}
{{- $defaults := dict "enabled" false "storeSummaries" false "autoPublish" false
      "networkPolicy" (dict "enabled" true) "queueDir" "/data/inspection-queue"
      "replicaCount" 1 "tmpSizeLimit" "256Mi" "shmSizeLimit" "64Mi"
      "resources" (dict "requests" (dict "cpu" "100m" "memory" "512Mi") "limits" (dict "cpu" "2" "memory" "2Gi")) -}}
{{- mergeOverwrite $defaults (.Values.inspectionWorker | default dict) | toYaml -}}
{{- end -}}

{{/* Common name/label helpers. */}}
{{- define "curio.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "curio.fullname" -}}
{{- if .Values.fullnameOverride -}}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- $name := default .Chart.Name .Values.nameOverride -}}
{{- if contains $name .Release.Name -}}
{{- .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{- define "curio.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "curio.labels" -}}
helm.sh/chart: {{ include "curio.chart" . }}
app.kubernetes.io/name: {{ include "curio.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
app.kubernetes.io/part-of: curio
{{- end -}}

{{- define "curio.selectorLabels" -}}
app.kubernetes.io/name: {{ include "curio.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{- define "curio.serviceAccountName" -}}
{{- if .Values.serviceAccount.create -}}
{{- default (include "curio.fullname" .) .Values.serviceAccount.name -}}
{{- else -}}
{{- default "default" .Values.serviceAccount.name -}}
{{- end -}}
{{- end -}}

{{- define "curio.image" -}}
{{- printf "%s:%s" .Values.image.repository (default .Chart.AppVersion .Values.image.tag) -}}
{{- end -}}

{{/* Name of the Secret holding SESSION_SECRET, DATABASE_URL, SMTP_PASSWORD, ... */}}
{{- define "curio.secretName" -}}
{{- if .Values.secrets.existingSecret -}}
{{- .Values.secrets.existingSecret -}}
{{- else -}}
{{- printf "%s-secrets" (include "curio.fullname" .) -}}
{{- end -}}
{{- end -}}

{{- define "curio.configMapName" -}}
{{- printf "%s-config" (include "curio.fullname" .) -}}
{{- end -}}

{{- define "curio.renderOrigin" -}}
{{- if .Values.urls.renderOrigin -}}
{{- .Values.urls.renderOrigin -}}
{{- else if and .Values.ingress.enabled .Values.ingress.renderOrigin.enabled -}}
{{- printf "https://%s" .Values.ingress.renderOrigin.host -}}
{{- end -}}
{{- end -}}

{{/*
Shared security context blocks: every workload runs non-root, without a writable root
filesystem, without added capabilities, and without privilege escalation.
*/}}
{{- define "curio.podSecurityContext" -}}
{{- toYaml .Values.podSecurityContext -}}
{{- end -}}

{{- define "curio.containerSecurityContext" -}}
{{- toYaml .Values.securityContext -}}
{{- end -}}
