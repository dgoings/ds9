# syntax=docker/dockerfile:1
FROM debian:trixie-slim AS build
ARG NODE_VERSION
ARG TARGETARCH
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates xz-utils libatomic1
RUN case "$TARGETARCH" in \
      amd64) echo x64 > /tmp/arch ;; \
      arm64) echo arm64 > /tmp/arch ;; \
      *) echo "unsupported TARGETARCH: $TARGETARCH" >&2; exit 1 ;; \
    esac

# Verify the tarball against the release's checksums before unpacking it.
WORKDIR /tmp/node
RUN arch=$(cat /tmp/arch) \
 && base="https://nodejs.org/dist/v${NODE_VERSION}" \
 && archive="node-v${NODE_VERSION}-linux-${arch}.tar.xz" \
 && curl -fsSLO "$base/$archive" \
 && curl -fsSLO "$base/SHASUMS256.txt" \
 && grep " ${archive}\$" SHASUMS256.txt | sha256sum -c - \
 && mkdir -p /out/usr/local \
 && tar xJf "$archive" -C /out/usr/local --strip-components=1 --exclude='*/CHANGELOG.md' --exclude='*/README.md' --exclude='*/LICENSE'

# Node links against libatomic, which the sandbox image doesn't have.
RUN mkdir -p /out/usr/lib \
 && cp -a /usr/lib/$(uname -m)-linux-gnu /out/usr/lib/ \
 && find /out/usr/lib/$(uname -m)-linux-gnu -mindepth 1 ! -name 'libatomic.so*' -delete

FROM scratch
COPY --from=build /out /
