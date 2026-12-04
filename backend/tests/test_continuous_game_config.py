import os
import subprocess
import sys
import unittest
from pathlib import Path

from app.game_generation import create_redis_client

BACKEND = Path(__file__).resolve().parents[1]


class GameApplicationConfigurationTests(unittest.TestCase):
    def test_application_always_mounts_individual_session_api(self) -> None:
        # FastAPI >= 0.165 mounts included routers lazily (_IncludedRouter),
        # so per-route introspection via route.path is no longer possible.
        # The endpoint is verified by its registered path instead: url_path_for
        # resolves through the lazy structures, and a request proves the route
        # answers (401 without authentication, never 404).
        code = (
            "import main; "
            "from fastapi.testclient import TestClient; "
            "assert main.app.url_path_for('submit_guess') == '/game/guess/'; "
            "client = TestClient(main.app); "
            "response = client.post('/game/guess/', "
            "json={'session_id': '00000000-0000-0000-0000-000000000000', "
            "'placement_id': '00000000-0000-0000-0000-000000000000', "
            "'answer': 'x'}); "
            "assert response.status_code == 401, response.status_code; "
            "print('mounted')"
        )
        environment = {
            **os.environ,
            "REDIS_URL": "redis://127.0.0.1:1/0",
            "CONTINUOUS_GAME_ENABLED": "false",
        }
        result = subprocess.run(
            [sys.executable, "-c", code],
            cwd=BACKEND,
            env=environment,
            capture_output=True,
            text=True,
            timeout=120,
            check=True,
        )

        self.assertEqual(
            result.stdout.strip().splitlines()[-1],
            "mounted",
        )

    def test_game_generation_bootstrap_requires_redis(self) -> None:
        with self.assertRaisesRegex(ValueError, "REDIS_URL must be configured"):
            create_redis_client(None)


if __name__ == "__main__":
    unittest.main()
