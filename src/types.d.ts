import type { Block } from 'prismarine-block';
import type { Vec3 } from 'vec3';

/**
 * mineflayer ships `_genericPlace` / `_placeBlockWithOptions` but does not declare them, because they
 * are nominally internal. We need them: `forceLook: 'ignore'` is the only way to place a block without
 * mineflayer overwriting the yaw, and chest orientation is derived from yaw server-side.
 *
 * Verified against mineflayer 4.37.1, lib/plugins/{place_block,generic_place}.js.
 */
declare module 'mineflayer' {
  interface PlaceBlockOptions {
    /** 'ignore' skips the lookAt entirely and keeps whatever rotation the caller set. */
    forceLook?: boolean | 'ignore';
    swingArm?: 'right' | 'left';
    showHand?: boolean;
    offhand?: boolean;
    /** Nudges cursorY to 0.75 / 0.25. Only applied when the clicked face is horizontal. */
    half?: 'top' | 'bottom';
    /** Full manual cursor vector, overriding the computed one. */
    delta?: Vec3;
  }

  interface Bot {
    _placeBlockWithOptions(
      referenceBlock: Block,
      faceVector: Vec3,
      options: PlaceBlockOptions,
    ): Promise<void>;
    _genericPlace(
      referenceBlock: Block,
      faceVector: Vec3,
      options: PlaceBlockOptions,
    ): Promise<void>;
    /** Sends the start-fall-flying entity action. Throws if already gliding / in water / no elytra. */
    elytraFly(): Promise<void>;
    /** Non-zero while a firework rocket is actively boosting the bot. */
    fireworkRocketDuration: number;
  }

  interface Entity {
    elytraFlying?: boolean;
  }
}
