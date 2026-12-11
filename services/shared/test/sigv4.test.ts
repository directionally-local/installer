import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { amzDate, canonicalUri, signAwsRequest } from "../src/sigv4.js";

/**
 * The signer against AWS's published examples. The three `.authz` values below are copied
 * verbatim from the official AWS SigV4 test suite (the `aws4_testsuite` fixtures that ship with
 * botocore). If one ever fails, the backup's PUTs are not being signed the way AWS expects
 * (403 SignatureDoesNotMatch) and nothing should ship.
 *
 * The suite has no PUT vector, so the S3 PUT case is cross-checked against a value computed by
 * an independent implementation (Python's hmac/hashlib) from AWS's documented algorithm.
 */

const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

describe("SigV4 (AWS's published examples)", () => {
  it("get-vanilla", async () => {
    const signed = await signAwsRequest({
      accessKeyId: "AKIDEXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
      region: "us-east-1",
      service: "service",
      method: "GET",
      url: "https://example.amazonaws.com/",
      headers: { host: "example.amazonaws.com", "x-amz-date": "20150830T123600Z" },
      payloadHash: EMPTY_SHA256,
    });
    assert.equal(
      signed.authorization,
      "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31",
    );
  });

  it("post-x-www-form-urlencoded (a body hash and a content-type header)", async () => {
    const signed = await signAwsRequest({
      accessKeyId: "AKIDEXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
      region: "us-east-1",
      service: "service",
      method: "POST",
      url: "https://example.amazonaws.com/",
      headers: { "content-type": "application/x-www-form-urlencoded", host: "example.amazonaws.com", "x-amz-date": "20150830T123600Z" },
      payloadHash: "9095672bbd1f56dfc5b65f3e153adc8731a4a654192329106275f4c7b24d0b6e",
    });
    assert.equal(
      signed.authorization,
      "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=ff11897932ad3f4e8b18135d722051e5ac45fc38421b1da7b9d196a0fe09473a",
    );
  });

  it("get-header-value-trim (values trimmed, internal runs collapsed)", async () => {
    const signed = await signAwsRequest({
      accessKeyId: "AKIDEXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
      region: "us-east-1",
      service: "service",
      method: "GET",
      url: "https://example.amazonaws.com/",
      headers: { host: "example.amazonaws.com", "my-header1": "value1", "my-header2": '"a   b   c"', "x-amz-date": "20150830T123600Z" },
      payloadHash: EMPTY_SHA256,
    });
    assert.equal(
      signed.authorization,
      "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;my-header1;my-header2;x-amz-date, Signature=acc3ed3afb60bb290fc8d2dd0098b9911fcaa05412b367055dee359757a9c736",
    );
  });

  it("S3 PUT of the backup object (cross-checked with an independent implementation)", async () => {
    const body = "the nightly backup bytes";
    const payloadHash = "6932d463cd6144188d091d44229d4ca3a592dc38ccac01ca5d02e9cc4d514b0a";
    assert.equal(payloadHash, await sha256HexForTest(body));
    const signed = await signAwsRequest({
      accessKeyId: "AKIAIOSFODNN7EXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
      region: "us-east-1",
      service: "s3",
      method: "PUT",
      url: "https://dl-user-data-backup.s3.us-east-1.amazonaws.com/free/2026-12-11.json.gz",
      headers: { "content-type": "application/octet-stream" },
      payloadHash,
      now: new Date("2026-12-11T00:20:00Z"),
    });
    assert.equal(
      signed.authorization,
      "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20261211/us-east-1/s3/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date, Signature=28bb03c0ebd2321c72cfb28d609467f4719d42429c99b3556a19a0c86c5fb279",
    );
  });

  it("only S3 adds the payload hash header by itself", async () => {
    const request = {
      accessKeyId: "AKIDEXAMPLE",
      secretAccessKey: "secret",
      region: "us-east-1",
      method: "GET",
      url: "https://example.amazonaws.com/",
      headers: { host: "example.amazonaws.com", "x-amz-date": "20150830T123600Z" },
      payloadHash: EMPTY_SHA256,
    };
    assert.equal((await signAwsRequest({ ...request, service: "service" })).headers["x-amz-content-sha256"], undefined);
    assert.equal((await signAwsRequest({ ...request, service: "s3" })).headers["x-amz-content-sha256"], EMPTY_SHA256);
  });

  it("encodes each path segment once (no double-encoding of %24)", () => {
    assert.equal(canonicalUri("/test%24file.text"), "/test%24file.text");
    assert.equal(canonicalUri("/free/2026-12-11.json.gz"), "/free/2026-12-11.json.gz");
    assert.equal(canonicalUri("/"), "/");
  });

  it("formats the AWS timestamp", () => {
    assert.deepEqual(amzDate(new Date("2026-12-11T00:20:00Z")), { amz: "20261211T002000Z", dateStamp: "20261211" });
  });
});

async function sha256HexForTest(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
