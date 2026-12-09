FROM golang:1.24-alpine AS builder
WORKDIR /app
COPY backends/go/ ./backends/go/
WORKDIR /app/backends/go
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/falcon-reach-server-go ./cmd/falcon-reach-server

FROM alpine:3.21
RUN apk add --no-cache ca-certificates tzdata
COPY --from=builder /out/falcon-reach-server-go /usr/local/bin/falcon-reach-server-go
ENV FALCON_REACH_LISTEN_ADDR=0.0.0.0:8096
ENV FALCON_REACH_DB_PATH=/data/falcon-reach.sqlite
VOLUME ["/data"]
EXPOSE 8096
ENTRYPOINT ["/usr/local/bin/falcon-reach-server-go"]
