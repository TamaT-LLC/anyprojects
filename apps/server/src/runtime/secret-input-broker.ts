import { type EngineId, isValidEngineInput } from "@anyprojects/contracts";

export interface InputBinding {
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
      expected.engine !== binding.engine ||
      expected.purpose !== binding.purpose ||
      expected.owner !== binding.owner ||
      expected.expiresAt !== binding.expiresAt ||
      !isValidEngineInput(input)
    )
      return "input_unavailable";

    this.close(binding.sessionId);
    const value = input.trim();
    const bytes = Buffer.allocUnsafeSlow(value.length);
    try {
      bytes.write(value, "ascii");
      await slot.consume(bytes);
    } catch {
      return "input_unavailable";
    } finally {
      bytes.fill(0);
    }
  }
}
