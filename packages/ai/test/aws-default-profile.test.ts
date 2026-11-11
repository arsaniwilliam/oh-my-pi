import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { clearAwsCredentialCache, resolveAwsCredentials } from "@oh-my-pi/pi-ai/providers/aws-credentials";
import { resolveAwsRegistryApiKey } from "@oh-my-pi/pi-ai/registry/aws";
import { setAwsDefaultProfile } from "@oh-my-pi/pi-ai/utils/aws-profile";
import { removeWithRetries } from "../../utils/src/temp";
import { withEnv } from "./helpers";

const EMPTY_AWS_ENV = {
	AWS_ACCESS_KEY_ID: undefined,
	AWS_SECRET_ACCESS_KEY: undefined,
	AWS_SESSION_TOKEN: undefined,
	AWS_BEARER_TOKEN_BEDROCK: undefined,
	AWS_BEDROCK_SKIP_AUTH: undefined,
	AWS_PROFILE: undefined,
	AWS_SDK_LOAD_CONFIG: undefined,
	AWS_REGION: "us-east-1",
	AWS_DEFAULT_REGION: undefined,
	AWS_WEB_IDENTITY_TOKEN_FILE: undefined,
	AWS_ROLE_ARN: undefined,
	AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: undefined,
	AWS_CONTAINER_CREDENTIALS_FULL_URI: undefined,
	AWS_EXECUTION_ENV: undefined,
	AWS_EC2_METADATA_SERVICE_ENDPOINT: undefined,
	AWS_EC2_METADATA_DISABLED: "true",
};

async function withProfiles(credentials: string, fn: (env: Record<string, string>) => Promise<void>): Promise<void> {
	const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "aws-default-profile-"));
	try {
		const credentialsPath = path.join(tmp, "credentials");
		await Bun.write(credentialsPath, credentials);
		await fn({ AWS_SHARED_CREDENTIALS_FILE: credentialsPath, AWS_CONFIG_FILE: path.join(tmp, "missing-config") });
	} finally {
		await removeWithRetries(tmp);
	}
}

const TWO_PROFILES =
	"[work]\naws_access_key_id = AKIDWORK\naws_secret_access_key = work-secret\n" +
	"[personal]\naws_access_key_id = AKIDPERSONAL\naws_secret_access_key = personal-secret\n";

afterEach(() => {
	setAwsDefaultProfile(undefined);
	clearAwsCredentialCache();
});

describe("configured default AWS profile", () => {
	test("selects credentials without AWS_PROFILE and beats AWS_PROFILE", async () => {
		await withProfiles(TWO_PROFILES, async files => {
			setAwsDefaultProfile("work");
			await withEnv({ ...EMPTY_AWS_ENV, ...files }, async () => {
				expect((await resolveAwsCredentials()).accessKeyId).toBe("AKIDWORK");
			});
			clearAwsCredentialCache();
			await withEnv({ ...EMPTY_AWS_ENV, ...files, AWS_PROFILE: "personal" }, async () => {
				expect((await resolveAwsCredentials()).accessKeyId).toBe("AKIDWORK");
			});
		});
	});

	test("an explicit per-call profile beats the configured default", async () => {
		await withProfiles(TWO_PROFILES, async files => {
			setAwsDefaultProfile("work");
			await withEnv({ ...EMPTY_AWS_ENV, ...files }, async () => {
				expect((await resolveAwsCredentials({ profile: "personal" })).accessKeyId).toBe("AKIDPERSONAL");
			});
		});
	});

	test("makes Bedrock available when only the configured profile has credentials", async () => {
		await withProfiles(TWO_PROFILES, async files => {
			await withEnv({ ...EMPTY_AWS_ENV, ...files }, async () => {
				expect(resolveAwsRegistryApiKey()).toBeUndefined();
				setAwsDefaultProfile("work");
				expect(resolveAwsRegistryApiKey()).toBeDefined();
				setAwsDefaultProfile("");
				expect(resolveAwsRegistryApiKey()).toBeUndefined();
			});
		});
	});
});
