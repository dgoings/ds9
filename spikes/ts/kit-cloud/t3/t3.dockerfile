# syntax=docker/dockerfile:1
FROM debian:trixie-slim AS build
ARG T3_VERSION
ARG TARGETARCH
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates
RUN case "$TARGETARCH" in \
      amd64|arm64) ;; \
      *) echo "unsupported TARGETARCH: $TARGETARCH" >&2; exit 1 ;; \
    esac

# The self-contained t3 release archive (the same one T3's SSH launcher
# downloads), so `t3 serve` / `t3 pair` work without npm or a first-run
# download. Stock linux-arm64 builds run on 16 KiB page kernels since v0.1.4.
WORKDIR /tmp/t3
# "latest" is looked up here, from where GitHub's releases/latest redirects.
RUN case "$TARGETARCH" in amd64) arch=x64 ;; arm64) arch=arm64 ;; esac \
 && version="${T3_VERSION}" \
 && if [ "$version" = latest ]; then \
      version="$(curl -fsSI https://github.com/pingdotgg/t3code/releases/latest | tr -d '\r' | sed -n 's|^[Ll]ocation: .*/tag/v\([0-9][0-9.]*\)$|\1|p')"; \
    fi \
 && case "$version" in ''|*[!0-9.]*) echo "could not find the latest T3 release" >&2; exit 1 ;; esac \
 && base="https://github.com/pingdotgg/t3code/releases/download/v${version}" \
 && archive="t3-${version}-linux-${arch}.tar.gz" \
 && curl -fsSLO "$base/$archive" \
 && curl -fsSLO "$base/SHA256SUMS" \
 && grep " \*\{0,1\}${archive}\$" SHA256SUMS | sha256sum -c - \
 && mkdir -p /out/opt/t3 /out/usr/local/bin \
 && tar xzf "$archive" -C /out/opt/t3 --strip-components=1 \
 && ln -s /opt/t3/t3 /out/usr/local/bin/t3

# A system libatomic1 as a fallback. The t3 runtime bundles its own in
# /opt/t3/lib, but Docker's t3code kit installs the system one too, and the
# v3 claude base (Ubuntu 26.04) lacks it. Copied from the matching Ubuntu
# release rather than installed with apt at create, which would race the
# base image's own background apt-get update.
FROM ubuntu:26.04 AS libatomic
RUN apt-get update && apt-get install -y --no-install-recommends libatomic1 \
 && mkdir -p /out \
 && cp -a --parents /usr/lib/*-linux-gnu/libatomic.so.1* /out/

FROM scratch
COPY --from=build /out /
COPY --from=libatomic /out /
COPY --chmod=0755 scripts/ /usr/local/bin/
