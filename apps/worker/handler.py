"""SQS Lambda handler — convert uploaded PDFs to Kindle EPUBs."""

from __future__ import annotations

import json
import logging
import os
import tempfile
from pathlib import Path
from typing import Any

import boto3

from converter.pipeline import convert_pdf_to_epub

logger = logging.getLogger()
logger.setLevel(os.environ.get("POWERTOOLS_LOG_LEVEL", "INFO"))

ddb = boto3.resource("dynamodb")
s3 = boto3.client("s3")

TABLE_NAME = os.environ["JOBS_TABLE_NAME"]
BUCKET_NAME = os.environ["DATA_BUCKET_NAME"]
REGION = os.environ.get("AWS_REGION", "us-east-2")


def _job_keys(user_id: str, job_id: str) -> dict[str, str]:
    return {"pk": f"USER#{user_id}", "sk": f"JOB#{job_id}"}


def _iso_now() -> str:
    from datetime import datetime, timezone

    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def process_job(user_id: str, job_id: str) -> None:
    table = ddb.Table(TABLE_NAME)
    key = _job_keys(user_id, job_id)
    existing = table.get_item(Key=key)
    item = existing.get("Item")
    if not item:
        raise RuntimeError(f"Job {job_id} not found")

    table.update_item(
        Key=key,
        UpdateExpression="SET #status = :status, updatedAt = :updatedAt",
        ExpressionAttributeNames={"#status": "status"},
        ExpressionAttributeValues={":status": "processing", ":updatedAt": _iso_now()},
    )

    upload_key = item["uploadKey"]
    source_file_name = item["sourceFileName"]

    with tempfile.TemporaryDirectory(prefix=f"job-{job_id}-") as work_dir:
        pdf_path = Path(work_dir) / source_file_name
        obj = s3.get_object(Bucket=BUCKET_NAME, Key=upload_key)
        pdf_path.write_bytes(obj["Body"].read())

        converted = convert_pdf_to_epub(
            {
                "pdf_bytes": pdf_path.read_bytes(),
                "source_file_name": source_file_name,
                "work_dir": work_dir,
                "bucket": BUCKET_NAME,
                "region": REGION,
                "s3_key": upload_key,
                "skip_upload": True,
            }
        )

        base = f"users/{user_id}/outputs/{job_id}"
        epub_key = f"{base}/{Path(converted.epub_path).name}"
        ir_key = f"{base}/document.json"
        markdown_key = f"{base}/document.md"

        s3.put_object(
            Bucket=BUCKET_NAME,
            Key=epub_key,
            Body=Path(converted.epub_path).read_bytes(),
            ContentType="application/epub+zip",
        )
        s3.put_object(
            Bucket=BUCKET_NAME,
            Key=ir_key,
            Body=Path(converted.ir_path).read_bytes(),
            ContentType="application/json",
        )
        s3.put_object(
            Bucket=BUCKET_NAME,
            Key=markdown_key,
            Body=Path(converted.markdown_path).read_bytes(),
            ContentType="text/markdown; charset=utf-8",
        )

        title = converted.document.meta.title
        table.update_item(
            Key=key,
            UpdateExpression=(
                "SET #status = :status, updatedAt = :updatedAt, title = :title, "
                "epubKey = :epubKey, irKey = :irKey, markdownKey = :markdownKey "
                "REMOVE errorMessage"
            ),
            ExpressionAttributeNames={"#status": "status"},
            ExpressionAttributeValues={
                ":status": "succeeded",
                ":updatedAt": _iso_now(),
                ":title": title,
                ":epubKey": epub_key,
                ":irKey": ir_key,
                ":markdownKey": markdown_key,
            },
        )


def handler(event: dict[str, Any], _context: Any) -> None:
    for record in event.get("Records", []):
        body = json.loads(record["body"])
        user_id = body["userId"]
        job_id = body["jobId"]
        logger.info("Processing conversion job userId=%s jobId=%s", user_id, job_id)
        try:
            process_job(user_id, job_id)
            logger.info("Conversion job succeeded jobId=%s", job_id)
        except Exception:
            logger.exception("Conversion job failed jobId=%s", job_id)
            try:
                table = ddb.Table(TABLE_NAME)
                table.update_item(
                    Key=_job_keys(user_id, job_id),
                    UpdateExpression="SET #status = :status, updatedAt = :updatedAt, errorMessage = :err",
                    ExpressionAttributeNames={"#status": "status"},
                    ExpressionAttributeValues={
                        ":status": "failed",
                        ":updatedAt": _iso_now(),
                        ":err": "conversion failed",
                    },
                )
            except Exception:
                logger.exception("Failed to mark job as failed jobId=%s", job_id)
            raise
