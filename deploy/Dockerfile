# Build from project root: docker build -t phs -f deploy/Dockerfile .
FROM python:3.11-slim
WORKDIR /app
COPY . /app
ENV PHS_DATA_DIR=/data
VOLUME ["/data"]
EXPOSE 8080
CMD ["python", "main.py", "--cli", "--host", "0.0.0.0", "--port", "8080"]
