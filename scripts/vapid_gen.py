#!/usr/bin/env python3
"""웹 푸시(VAPID) 키쌍 생성기.

- 표준출력(stdout)으로 개인키 PEM 만 내보냅니다. 이 값을 그대로 저장소 시크릿에 넣습니다.
  예)  python3 scripts/vapid_gen.py | vault add-secret VAPID_PRIVATE_KEY
- 표준오류(stderr)로 브라우저(프론트)에 넣을 공개키(base64url, 무압축 65바이트)를 알려 줍니다.

공개키는 공개되어도 되는 값이고, 개인키는 절대 코드/저장소에 평문으로 커밋하지 마세요.
"""

import base64
import sys

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec


def b64url(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def main() -> None:
    key = ec.generate_private_key(ec.SECP256R1())
    pem = key.private_bytes(
        encoding=serialization.Encoding.PEM,
        format=serialization.PrivateFormat.PKCS8,
        encryption_algorithm=serialization.NoEncryption(),
    ).decode("ascii")
    pub = key.public_key().public_bytes(
        encoding=serialization.Encoding.X962,
        format=serialization.PublicFormat.UncompressedPoint,
    )
    sys.stdout.write(pem)
    sys.stdout.flush()
    sys.stderr.write(b64url(pub) + "\n")


if __name__ == "__main__":
    main()
