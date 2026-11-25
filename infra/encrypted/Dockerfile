# Disposable rehearsal image.
#
# Built per run and deleted by rehearse-encrypted-runtime.sh. It contains the
# compiled application guard, the Linux volume tools, and a real PostgreSQL 18
# server so the rehearsal writes an actual database onto the LUKS2 volume.
#
# Nothing here is a deployment image: it is privileged, it has a shell, and it is
# only ever started by the rehearsal script.
FROM node:24-alpine@sha256:8a32c8cf649a49915a66e81e7a609223c708d0adabf288ee3f4077d765542f85

RUN apk add --no-cache \
      cryptsetup=2.8.6-r0 \
      e2fsprogs=1.47.4-r0 \
      postgresql18=18.6-r0 \
      postgresql18-client=18.6-r0 \
      util-linux=2.42.3-r1 \
      shadow=4.18.0-r1 \
      su-exec=0.3-r0 \
    && rm -rf /var/cache/apk/*

# The rehearsal asserts the exact kernel-facing tool versions it used.
RUN cryptsetup --version && losetup --version | head -1 && initdb --version

ENV AEGIS_REPORT=/work/report.jsonl

COPY infra/encrypted/ /work/
COPY apps/api/dist/ /work/dist/

RUN chmod 0755 /work/stages.sh /work/stage-record.cjs /work/stage-summarise.cjs \
    && mkdir -p /srv/aegis-data \
    && chown root:root /work/dist/encrypted-storage.js

# The disposable LUKS rehearsal needs root.
# nosemgrep: dockerfile.security.missing-user-entrypoint.missing-user-entrypoint
ENTRYPOINT ["/work/stages.sh"]
