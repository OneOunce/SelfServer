"""Entry point: GUI or CLI mode."""
import argparse
import os
import sys
import webbrowser
from pathlib import Path
from typing import Optional

from config import Config, get_data_dir_from_env


def run_cli(config: Config, host: Optional[str], port: Optional[int], auto_open: bool,
            https: bool = False, cert: Optional[str] = None, key: Optional[str] = None):
    from server import create_server

    if host:
        config.set("server", "host", host)
    if port:
        config.set("server", "port", str(port))
    if https:
        config.set("server", "https_enabled", "true")
    if cert:
        config.set("server", "https_cert", cert)
    if key:
        config.set("server", "https_key", key)
    config.save()

    server = create_server(config)
    actual_host = config.get("server", "host")
    actual_port = int(config.get("server", "port"))

    display_host = "127.0.0.1" if actual_host in ("0.0.0.0", "::") else actual_host
    url_host = f"[{display_host}]" if ":" in display_host else display_host
    scheme = "https" if config.get_https_enabled() else "http"
    url = f"{scheme}://{url_host}:{actual_port}/"
    print(f"Server running at {url}")

    if auto_open:
        webbrowser.open(url)

    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down...")
        server.shutdown()


def main():
    parser = argparse.ArgumentParser(description="Personal Homepage Server")
    parser.add_argument("--cli", action="store_true", help="Run in command-line mode (no GUI)")
    parser.add_argument("--host", type=str, help="Bind address")
    parser.add_argument("--port", type=int, help="Bind port")
    parser.add_argument("--db-password", type=str, help="Database unlock password")
    parser.add_argument("--data-dir", type=str, help="Data directory")
    parser.add_argument("--auto-open-browser", type=str, choices=["true", "false"], help="Auto open browser")
    parser.add_argument("--https", action="store_true", help="Serve over HTTPS using the configured certificate")
    parser.add_argument("--https-cert", type=str, help="TLS certificate file (PEM)")
    parser.add_argument("--https-key", type=str, help="TLS private key file (PEM)")

    args = parser.parse_args()

    data_dir = Path(args.data_dir) if args.data_dir else get_data_dir_from_env()
    config = Config(data_dir)

    if args.cli:
        db_password = args.db_password or os.environ.get("PHS_DB_PASSWORD") or config.get_db_password()
        if not db_password:
            print("Error: database password is required. Use --db-password or PHS_DB_PASSWORD.")
            sys.exit(1)
        config.set_db_password(db_password)
        auto_open = args.auto_open_browser == "true" if args.auto_open_browser else False
        run_cli(config, args.host, args.port, auto_open, args.https, args.https_cert, args.https_key)
    else:
        try:
            import tkinter
            from gui import run_gui
            run_gui(config)
        except ImportError:
            print("tkinter not available, falling back to CLI mode.")
            db_password = args.db_password or os.environ.get("PHS_DB_PASSWORD") or config.get_db_password()
            if not db_password:
                print("Error: database password is required. Use --db-password or PHS_DB_PASSWORD.")
                sys.exit(1)
            config.set_db_password(db_password)
            run_cli(config, args.host, args.port, False, args.https, args.https_cert, args.https_key)


if __name__ == "__main__":
    main()
