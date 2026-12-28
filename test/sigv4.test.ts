import { describe, expect, it } from 'vitest';
import { signV4 } from '../src/sigv4';

describe('SigV4', () => {
  // The "get-vanilla" case of AWS's published signature test suite.
  it('matches the AWS test-suite signature', () => {
    const headers = signV4({
      method: 'GET',
      url: 'https://example.amazonaws.com/',
      headers: {},
      body: '',
      region: 'us-east-1',
      service: 'service',
      accessKeyId: 'AKIDEXAMPLE',
      secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY',
      date: new Date('2015-08-30T12:36:00Z'),
    });
    expect(headers.Authorization).toBe(
      'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31',
    );
    expect(headers['x-amz-date']).toBe('20150830T123600Z');
    expect(headers.host).toBeUndefined();
  });

  it('signs the session token and the other headers', () => {
    const headers = signV4({
      method: 'POST',
      url: 'https://secretsmanager.eu-west-1.amazonaws.com/',
      headers: { 'Content-Type': 'application/x-amz-json-1.1', 'X-Amz-Target': 'secretsmanager.GetSecretValue' },
      body: '{"SecretId":"a"}',
      region: 'eu-west-1',
      service: 'secretsmanager',
      accessKeyId: 'AK',
      secretAccessKey: 'SK',
      sessionToken: 'TOKEN',
      date: new Date('2026-12-23T10:00:00Z'),
    });
    expect(headers['x-amz-security-token']).toBe('TOKEN');
    expect(headers.Authorization).toContain('SignedHeaders=content-type;host;x-amz-date;x-amz-security-token;x-amz-target');
  });
});
