import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export interface AwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  expiration?: number; // epoch ms
}

export interface AwsConfig {
  region: string;
  profile: string;
  credentials: AwsCredentials;
}

function sha256Hex(data: string | Uint8Array): string {
  const hasher = new Bun.CryptoHasher('sha256');
  hasher.update(data);
  return hasher.digest('hex');
}

function hmacSha256(key: string | Uint8Array, data: string): Uint8Array {
  const hasher = new Bun.CryptoHasher('sha256', key);
  hasher.update(data);
  return new Uint8Array(hasher.digest());
}

function hmacSha256Hex(key: string | Uint8Array, data: string): string {
  const hasher = new Bun.CryptoHasher('sha256', key);
  hasher.update(data);
  return hasher.digest('hex');
}

function encodeRfc3986(str: string): string {
  return encodeURIComponent(str).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function encodeCanonicalPath(pathname: string): string {
  return pathname
    .split('/')
    .map((segment) => encodeRfc3986(decodeURIComponent(segment)))
    .join('/');
}

function formatAmzDate(date: Date): { amzDate: string; dateStamp: string } {
  const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, '');
  return {
    amzDate: iso, // YYYYMMDDTHHMMSSZ
    dateStamp: iso.slice(0, 8), // YYYYMMDD
  };
}

export function signAwsRequest(params: {
  method: string;
  url: string;
  service: string;
  region: string;
  credentials: AwsCredentials;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  now?: Date;
}): Record<string, string> {
  const parsed = new URL(params.url);
  const { amzDate, dateStamp } = formatAmzDate(params.now ?? new Date());
  const bodyBytes =
    params.body === undefined
      ? new Uint8Array(0)
      : typeof params.body === 'string'
        ? new TextEncoder().encode(params.body)
        : params.body;
  const payloadHash = sha256Hex(bodyBytes);

  const normalizedHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(params.headers ?? {})) {
    normalizedHeaders[k.toLowerCase()] = v.trim().replace(/\s+/g, ' ');
  }
  normalizedHeaders['host'] = parsed.host;
  normalizedHeaders['x-amz-date'] = amzDate;
  normalizedHeaders['x-amz-content-sha256'] = payloadHash;
  if (params.credentials.sessionToken) {
    normalizedHeaders['x-amz-security-token'] = params.credentials.sessionToken;
  }

  const sortedHeaderKeys = Object.keys(normalizedHeaders).sort();
  const canonicalHeaders = sortedHeaderKeys.map((k) => `${k}:${normalizedHeaders[k]}\n`).join('');
  const signedHeaders = sortedHeaderKeys.join(';');

  const queryPairs: [string, string][] = [];
  parsed.searchParams.forEach((value, key) => {
    queryPairs.push([encodeRfc3986(key), encodeRfc3986(value)]);
  });
  queryPairs.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));
  const canonicalQuery = queryPairs.map(([k, v]) => `${k}=${v}`).join('&');

  const canonicalUri = encodeCanonicalPath(parsed.pathname || '/');
  const canonicalRequest = [
    params.method.toUpperCase(),
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const credentialScope = `${dateStamp}/${params.region}/${params.service}/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const kDate = hmacSha256(`AWS4${params.credentials.secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, params.region);
  const kService = hmacSha256(kRegion, params.service);
  const kSigning = hmacSha256(kService, 'aws4_request');
  const signature = hmacSha256Hex(kSigning, stringToSign);

  const authHeader = `AWS4-HMAC-SHA256 Credential=${params.credentials.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const outHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(normalizedHeaders)) {
    if (k !== 'host') outHeaders[k] = v;
  }
  outHeaders['authorization'] = authHeader;
  return outHeaders;
}

// -----------------------------------------------------------------------------
// INI parser for ~/.aws/credentials & ~/.aws/config
// -----------------------------------------------------------------------------

function parseIniFile(filePath: string): Record<string, Record<string, string>> {
  if (!fs.existsSync(filePath)) return {};
  const text = fs.readFileSync(filePath, 'utf8');
  const sections: Record<string, Record<string, string>> = {};
  let current = '';
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const secMatch = line.match(/^\[([^\]]+)\]$/);
    if (secMatch) {
      current = secMatch[1].trim();
      if (!sections[current]) sections[current] = {};
      continue;
    }
    const eqIdx = line.indexOf('=');
    if (eqIdx > 0 && current) {
      const k = line.slice(0, eqIdx).trim();
      const v = line.slice(eqIdx + 1).trim();
      sections[current][k] = v;
    }
  }
  return sections;
}

function getConfigSection(configIni: Record<string, Record<string, string>>, profile: string): Record<string, string> {
  if (profile === 'default') {
    return configIni['default'] ?? configIni['profile default'] ?? {};
  }
  return configIni[`profile ${profile}`] ?? configIni[profile] ?? {};
}

// -----------------------------------------------------------------------------
// AWS Credential Provider (env -> shared INI -> aws CLI export-credentials)
// -----------------------------------------------------------------------------

export class AwsCredentialProvider {
  readonly profile: string;
  readonly region: string;
  private cached: AwsCredentials | null = null;

  constructor(opts: { profile?: string; region?: string } = {}) {
    this.profile = opts.profile || process.env.AWS_PROFILE || process.env.AWS_DEFAULT_PROFILE || 'default';
    const awsDir = path.join(os.homedir(), '.aws');
    const configFile = process.env.AWS_CONFIG_FILE || path.join(awsDir, 'config');
    const configIni = parseIniFile(configFile);
    const profileCfg = getConfigSection(configIni, this.profile);
    this.region =
      opts.region ||
      process.env.AWS_REGION ||
      process.env.AWS_DEFAULT_REGION ||
      profileCfg['region'] ||
      'us-east-2';
  }

  async getCredentials(): Promise<AwsCredentials> {
    // 1. Environment variables take top precedence (no expiry)
    if (process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY) {
      return {
        accessKeyId: process.env.AWS_ACCESS_KEY_ID,
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
        sessionToken: process.env.AWS_SESSION_TOKEN || undefined,
      };
    }

    // Return cached credentials if valid for at least another 60s
    if (this.cached && (!this.cached.expiration || this.cached.expiration - Date.now() > 60_000)) {
      return this.cached;
    }

    // 2. ~/.aws/credentials static keys for profile
    const awsDir = path.join(os.homedir(), '.aws');
    const credsFile = process.env.AWS_SHARED_CREDENTIALS_FILE || path.join(awsDir, 'credentials');
    const credsIni = parseIniFile(credsFile);
    const section = credsIni[this.profile];
    if (section?.['aws_access_key_id'] && section?.['aws_secret_access_key']) {
      this.cached = {
        accessKeyId: section['aws_access_key_id'],
        secretAccessKey: section['aws_secret_access_key'],
        sessionToken: section['aws_session_token'] || undefined,
      };
      return this.cached;
    }

    // 3. Fallback to AWS CLI export-credentials (supports SSO, assume-role, credential_process)
    const args = ['aws', 'configure', 'export-credentials', '--format', 'process'];
    if (this.profile && this.profile !== 'default') {
      args.push('--profile', this.profile);
    }

    try {
      const proc = Bun.spawn(args, { stdout: 'pipe', stderr: 'pipe' });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      if (exitCode === 0) {
        const parsed = JSON.parse(stdout) as {
          AccessKeyId?: string;
          SecretAccessKey?: string;
          SessionToken?: string;
          Expiration?: string;
        };
        if (parsed.AccessKeyId && parsed.SecretAccessKey) {
          this.cached = {
            accessKeyId: parsed.AccessKeyId,
            secretAccessKey: parsed.SecretAccessKey,
            sessionToken: parsed.SessionToken,
            expiration: parsed.Expiration ? Date.parse(parsed.Expiration) : undefined,
          };
          return this.cached;
        }
      } else {
        throw new Error(stderr.trim() || `aws configure export-credentials exited with ${exitCode}`);
      }
    } catch (err) {
      throw new Error(
        `Unable to resolve AWS credentials for profile "${this.profile}". ` +
          `Set AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY, configure ~/.aws/credentials, or log in with AWS CLI. ` +
          `Details: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    throw new Error(`Unable to resolve AWS credentials for profile "${this.profile}".`);
  }
}

// -----------------------------------------------------------------------------
// CloudFormation Stack Output Auto-Discovery
// -----------------------------------------------------------------------------

export interface StackOutputs {
  functionName?: string;
  functionArn?: string;
  bucketName?: string;
}

export async function discoverStackOutputs(
  stackName: string,
  credProvider: AwsCredentialProvider,
): Promise<StackOutputs> {
  const creds = await credProvider.getCredentials();
  const region = credProvider.region;
  const url = `https://cloudformation.${region}.amazonaws.com/`;
  const body = new URLSearchParams({
    Action: 'DescribeStacks',
    Version: '2010-05-15',
    StackName: stackName,
  }).toString();

  const headers = signAwsRequest({
    method: 'POST',
    url,
    service: 'cloudformation',
    region,
    credentials: creds,
    headers: {
      'content-type': 'application/x-www-form-urlencoded; charset=utf-8',
    },
    body,
  });

  const resp = await fetch(url, { method: 'POST', headers, body });
  const text = await resp.text();
  if (!resp.ok) {
    throw new Error(`CloudFormation DescribeStacks(${stackName}) failed (${resp.status}): ${text.slice(0, 300)}`);
  }

  const outputs: Record<string, string> = {};
  const outputsBlock = text.match(/<Outputs>([\s\S]*?)<\/Outputs>/)?.[1] ?? text;
  const memberRegex = /<member>([\s\S]*?)<\/member>/g;
  for (const match of outputsBlock.matchAll(memberRegex)) {
    const inner = match[1];
    const key = inner.match(/<OutputKey>([^<]+)<\/OutputKey>/)?.[1];
    const val = inner.match(/<OutputValue>([^<]+)<\/OutputValue>/)?.[1];
    if (key && val) outputs[key] = val;
  }

  return {
    functionName: outputs['FunctionName'],
    functionArn: outputs['FunctionArn'],
    bucketName: outputs['BucketName'],
  };
}
