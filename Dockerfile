# ClashShare 容器镜像
# 运行时必须提供 SECRET_KEY（固定值，否则重启后所有登录失效），数据保存在 /app/instance 卷。
FROM python:3.13-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    CLASHSHARE_BIND=0.0.0.0 \
    PORT=5000 \
    CLASHSHARE_SECURE_COOKIE=1 \
    CLASHSHARE_SYNC_INTERVAL=120

WORKDIR /app

RUN groupadd --system --gid 10001 clashshare \
    && useradd --system --uid 10001 --gid clashshare --home-dir /app/instance \
       --no-create-home --shell /usr/sbin/nologin clashshare

COPY requirements.txt .
RUN pip install -r requirements.txt

COPY . .
RUN install -d -o clashshare -g clashshare -m 700 /app/instance

USER clashshare
VOLUME ["/app/instance"]
EXPOSE 5000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD ["python", "-c", "import os, urllib.request; urllib.request.urlopen('http://127.0.0.1:%s/login' % os.environ.get('PORT', '5000'), timeout=4)"]

CMD ["python", "app.py", "serve"]
