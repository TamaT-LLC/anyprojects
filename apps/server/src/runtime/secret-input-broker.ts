import { type EngineId, isValidEngineInput, isValidPrivilegedInput } from "@anyprojects/contracts";

export type InputBinding = EngineLoginBinding | PrivilegedCommandBinding;
export interface PrivilegedCommandBinding {
  readonly purpose: "privileged_command";
  readonly sessionId: string;
  readonly hostId: string;
  readonly requestDigest: string;
  readonly owner: string;
  readonly expiresAt: number;
}
export interface EngineLoginBinding {
  readonly sessionId: string;
  readonly hostId: string;
  readonly engine: EngineId;
  readonly purpose: "engine_login";
  readonly owner: string;
  readonly expiresAt: number;
}

type Consume = (bytes: Buffer) => Promise<void>;

export class SecretInputBroker {
  private readonly slots = new Map<string, { binding: InputBinding; consume: Consume }>();

  open(binding: InputBinding, consume: Consume) {
    if (this.slots.has(binding.sessionId)) throw new Error("input_unavailable");
    this.slots.set(binding.sessionId, { binding: { ...binding }, consume });
  }

  close(sessionId: string) {
    this.slots.delete(sessionId);
  }

  closeAll() {
    this.slots.clear();
  }

  async submit(binding: InputBinding, input: string): Promise<"input_unavailable" | undefined> {
    const slot = this.slots.get(binding.sessionId);
    if (!slot) return "input_unavailable";
    const expected = slot.binding;
    if (expected.expiresAt <= Date.now()) {
      this.close(expected.sessionId);
      return "input_unavailable";
    }
    if (
      expected.hostId !== binding.hostId ||
      expected.purpose !== binding.purpose ||
      expected.owner !== binding.owner ||
      expected.expiresAt !== binding.expiresAt ||
      (expected.purpose === "engine_login"
        ? binding.purpose !== "engine_login" ||
          expected.engine !== binding.engine ||
          !isValidEngineInput(input)
        : binding.purpose !== "privileged_command" ||
          expected.requestDigest !== binding.requestDigest ||
          !isValidPrivilegedInput(input))
    )
      return "input_unavailable";

    this.close(binding.sessionId);
    const login = expected.purpose === "engine_login";
    const value = login ? input.trim() : input;
    const bytes = Buffer.allocUnsafeSlow(login ? value.length : Buffer.byteLength(value));
    try {
      bytes.write(value, login ? "ascii" : "utf8");
      await slot.consume(bytes);
    } catch {
      return "input_unavailable";
    } finally {
      bytes.fill(0);
    }
  }
}
