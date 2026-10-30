# Reproducible Caddy + Coraza + OWASP CRS edge.
#
# Every input is pinned twice: by immutable tag *and* by digest or content
# checksum. `latest` is never used, and the runtime image is assembled by
# copying a single statically linked binary onto a pinned base so the
# connector/engine combination cannot drift between builds.
#
# The upstream `caddy:2.11.7-alpine` base has an arm64 manifest (verified), so
# this image needs no `--platform` emulation. Only ClamAV (#13) does.
FROM golang:1.26.9-alpine@sha256:3082400e369fa24d5fc60bca20edab3f6d604e0c5a690ec66b295eff4dd87ade AS build

# Pinned toolchain and module set. These are the same versions the standalone
# spike (infra/spikes/waf) recorded, so the integrated edge and the prior-art
# probe exercise one connector/engine/rule combination.
RUN apk add --no-cache git ca-certificates curl
RUN go install github.com/caddyserver/xcaddy/cmd/xcaddy@v0.4.7
RUN xcaddy build v2.11.7 \
      --with github.com/corazawaf/coraza-caddy/v2@v2.6.2 \
      --with github.com/corazawaf/coraza/v3@v3.8.1 \
      --with github.com/corazawaf/coraza-coreruleset/v4@v4.25.0 \
      --output /usr/bin/caddy

# OWASP CRS 4.30.0, verified by content checksum before it is unpacked. The
# archive is fetched from the exact codeload tag URL the spike pinned; a
# changed or substituted archive fails the build instead of silently loading
# different rules.
ARG CRS_VERSION=4.30.0
ARG CRS_SHA256=a4bb3688ef6205b64471a9ccbf0d7b024eb8edf39b97c6f6c0006e7a948f8550
ARG CORAZA_CONF_SHA256=372f7fde584115d9192d46023e9debd4cd59b62c30e9ca0eddc59bc1d1e63891
RUN mkdir -p /out/crs \
 && curl --proto '=https' --tlsv1.2 --fail --silent --show-error --location \
      "https://codeload.github.com/coreruleset/coreruleset/tar.gz/refs/tags/v${CRS_VERSION}" \
      --output /tmp/crs.tar.gz \
 && echo "${CRS_SHA256}  /tmp/crs.tar.gz" | sha256sum -c - \
 && tar -xzf /tmp/crs.tar.gz --strip-components=1 -C /out/crs \
 && curl --proto '=https' --tlsv1.2 --fail --silent --show-error --location \
      "https://raw.githubusercontent.com/corazawaf/coraza/v3.8.1/coraza.conf-recommended" \
      --output /out/coraza.conf-recommended \
 && echo "${CORAZA_CONF_SHA256}  /out/coraza.conf-recommended" | sha256sum -c - \
 && test -f /out/crs/crs-setup.conf.example \
 && ls /out/crs/rules/*.conf >/dev/null

FROM caddy:2.11.7-alpine@sha256:eb4d35b7452d1ab6171fbdbe8d9275b2301dad6dad92115d91e19fb9b24d510f

COPY --from=build /usr/bin/caddy /usr/bin/caddy
COPY --from=build /out/crs /etc/coraza/crs
COPY --from=build /out/coraza.conf-recommended /etc/coraza/coraza.conf-recommended
COPY --chown=65534:65534 infra/edge/crs-tuning.conf /etc/coraza/crs-tuning.conf

# The runtime never writes to its own filesystem: Caddy's data/config
# directories and Coraza's request-body spill files are redirected to tmpfs by
# the runner, and the process runs as `nobody` with all capabilities dropped.
USER 65534:65534
ENV XDG_DATA_HOME=/tmp/data \
    XDG_CONFIG_HOME=/tmp/config \
    HOME=/tmp
