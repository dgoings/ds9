# syntax=docker/dockerfile:1
FROM debian:trixie-slim AS build
ARG TAILSCALE_VERSION
ARG TARGETARCH
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates
WORKDIR /tmp/ts
# Static binaries from pkgs.tailscale.com, checked against the published
# .sha256 next to each tarball.
RUN case "$TARGETARCH" in \
      amd64|arm64) ;; \
      *) echo "unsupported TARGETARCH: $TARGETARCH" >&2; exit 1 ;; \
    esac \
 && archive="tailscale_${TAILSCALE_VERSION}_${TARGETARCH}.tgz" \
 && curl -fsSLO "https://pkgs.tailscale.com/stable/$archive" \
 && echo "$(curl -fsSL "https://pkgs.tailscale.com/stable/$archive.sha256")  $archive" | sha256sum -c - \
 && tar xzf "$archive" --strip-components=1 \
 && install -D -m 0755 tailscale /out/usr/local/bin/tailscale \
 && install -D -m 0755 tailscaled /out/usr/local/bin/tailscaled
COPY --chmod=0755 scripts/ /out/usr/local/bin/

FROM scratch
COPY --from=build /out /
