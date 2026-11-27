# syntax=docker/dockerfile:1
FROM busybox:1.37 AS build
RUN mkdir -p /out/opt && echo marker-1 > /out/opt/ds9-marker

FROM scratch
COPY --from=build /out /
