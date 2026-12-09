// SPDX-License-Identifier: AGPL-3.0-only

package main

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	falconreach "github.com/sworrl/falcon-reach/backends/go"
)

func main() {
	cfg, err := falconreach.ConfigFromEnv()
	if err != nil {
		slog.Error("invalid config", "err", err)
		os.Exit(1)
	}

	srv, err := falconreach.NewServer(cfg)
	if err != nil {
		slog.Error("failed to initialize falcon-reach server", "err", err)
		os.Exit(1)
	}
	defer srv.Close()

	pollerCtx, pollerCancel := context.WithCancel(context.Background())
	defer pollerCancel()
	if srv.Updater() != nil {
		go srv.Updater().StartPoller(pollerCtx)
	}
	if srv.GeoIP() != nil {
		go srv.GeoIP().StartUpdater(pollerCtx)
	}

	httpSrv := &http.Server{
		Addr:              cfg.ListenAddr,
		Handler:           srv.Handler(),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       15 * time.Second,
		WriteTimeout:      30 * time.Second,
		IdleTimeout:       60 * time.Second,
	}

	go func() {
		slog.Info("falcon-reach Go backup server listening", "addr", cfg.ListenAddr, "db", cfg.DBPath)
		if err := httpSrv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			slog.Error("listen failed", "err", err)
			os.Exit(1)
		}
	}()

	stop := make(chan os.Signal, 1)
	signal.Notify(stop, syscall.SIGINT, syscall.SIGTERM)
	<-stop

	slog.Info("falcon-reach shutting down")
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := httpSrv.Shutdown(ctx); err != nil {
		slog.Error("shutdown error", "err", err)
	}
}
