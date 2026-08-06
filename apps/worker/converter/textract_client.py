"""AWS Textract async LAYOUT analysis helpers (boto3)."""

from __future__ import annotations

import os
import time
from typing import Any, Literal

import boto3

TextractJobStatus = Literal["IN_PROGRESS", "SUCCEEDED", "FAILED", "PARTIAL_SUCCESS"]


class ConverterError(Exception):
    """Raised when a Textract job fails or times out."""


def create_textract_client(region: str | None = None) -> Any:
    region = region or os.environ.get("AWS_REGION") or "us-east-2"
    return boto3.client("textract", region_name=region)


def start_layout_analysis(client: Any, bucket: str, key: str) -> str:
    result = client.start_document_analysis(
        DocumentLocation={"S3Object": {"Bucket": bucket, "Name": key}},
        FeatureTypes=["LAYOUT", "TABLES"],
    )
    job_id = result.get("JobId")
    if not job_id:
        raise ConverterError("Textract did not return a JobId.")
    return str(job_id)


def get_analysis_status(
    client: Any,
    job_id: str,
) -> dict[str, str | None]:
    result = client.get_document_analysis(JobId=job_id, MaxResults=1)
    return {
        "status": result.get("JobStatus") or "FAILED",
        "status_message": result.get("StatusMessage"),
    }


def collect_analysis_blocks(client: Any, job_id: str) -> list[dict[str, Any]]:
    blocks: list[dict[str, Any]] = []
    next_token: str | None = None
    while True:
        kwargs: dict[str, Any] = {"JobId": job_id, "MaxResults": 1000}
        if next_token:
            kwargs["NextToken"] = next_token
        page = client.get_document_analysis(**kwargs)
        blocks.extend(page.get("Blocks") or [])
        next_token = page.get("NextToken")
        if not next_token:
            break
    return blocks


def wait_for_analysis(
    client: Any,
    job_id: str,
    *,
    poll_ms: int = 3000,
    timeout_ms: int = 15 * 60 * 1000,
) -> list[dict[str, Any]]:
    started = time.time() * 1000
    while True:
        info = get_analysis_status(client, job_id)
        status = info["status"]
        if status in ("SUCCEEDED", "PARTIAL_SUCCESS"):
            return collect_analysis_blocks(client, job_id)
        if status == "FAILED":
            raise ConverterError(
                f"Textract job failed: {info.get('status_message') or 'unknown'}"
            )
        if (time.time() * 1000) - started > timeout_ms:
            raise ConverterError(f"Textract job timed out after {timeout_ms}ms")
        time.sleep(poll_ms / 1000.0)
