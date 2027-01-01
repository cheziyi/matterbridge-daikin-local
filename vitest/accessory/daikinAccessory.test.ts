/**
 * @file vitest/accessory/daikinAccessory.test.ts
 * @description This file contains the tests for the bridge between a Daikin unit and its Matter endpoints.
 * @author Calvin Che
 */

/**
 * WARNING!!!
 * The tests in this unit are supposed to run sequentially because they depend on the Matter state.
 */

import { DaikinConnectionError, type DaikinControl, DaikinError, type DaikinSensors } from 'daikin-local-control';
import type { MatterbridgeEndpoint } from 'matterbridge';
import { type ActionContext, CommonNumberTag } from 'matterbridge/matter';
import {
  BridgedDeviceBasicInformation,
  Descriptor,
  FanControl,
  ModeSelect,
  OnOff,
  RelativeHumidityMeasurement,
  TemperatureMeasurement,
  Thermostat,
} from 'matterbridge/matter/clusters';
import { log, setupTest } from 'matterbridge/test-utils/vitest';
import { addDevice, aggregator, createServerNode, createTestEnvironment, startServerNode, stopServerNode } from 'matterbridge/test-utils/vitest/matter';

import { DaikinAccessory, defaultCommandRetryDelaysInMs } from '../../src/accessory/daikinAccessory.js';
import { readFanSpeed } from '../../src/accessory/matterState.js';
import { moveSwingToPosition, PendingCommand } from '../../src/accessory/pendingCommand.js';
import type { SwitchedMode } from '../../src/config.js';
import { createCapabilities, createDeviceConfig, createFakeClient, type FakeClient, macOf } from '../fakeDaikin.js';

const online = { fabric: 1 } as unknown as ActionContext;
const offline = { offline: true } as unknown as ActionContext;
const vendorId = 0xfff1;

/**
 * Add every endpoint of an accessory to the test aggregator
 *
 * @param {DaikinAccessory} accessory The accessory.
 * @returns {Promise<void>} Resolves when the endpoints are active.
 */
async function addAccessory(accessory: DaikinAccessory): Promise<void> {
  for (const endpoint of accessory.endpoints) expect(await addDevice(aggregator, endpoint)).toBe(true);
}

/**
 * Get the label an endpoint is created with, which the Matter apps show as its name
 *
 * @param {MatterbridgeEndpoint | undefined} endpoint The endpoint.
 * @returns {string | undefined} The label, or undefined without an endpoint.
 */
function labelOf(endpoint: MatterbridgeEndpoint | undefined): string | undefined {
  return endpoint?.getClusterServerOptions(BridgedDeviceBasicInformation)?.nodeLabel;
}

/**
 * Get the switch of a mode, which the test needs
 *
 * @param {DaikinAccessory} accessory The accessory.
 * @param {SwitchedMode} mode The mode.
 * @returns {MatterbridgeEndpoint} The switch.
 * @throws {Error} When the accessory has no switch for the mode.
 */
function getModeSwitch(accessory: DaikinAccessory, mode: SwitchedMode): MatterbridgeEndpoint {
  const modeSwitch = accessory.modeSwitches.get(mode);
  if (modeSwitch === undefined) throw new Error(`The ${mode} mode switch is missing`);
  return modeSwitch;
}

/**
 * Write several attributes the way a controller does in one go: every value lands, then the changes are announced with a
 * fabric, one right after the other
 *
 * Nothing is awaited between the announcements, so however slow the machine is, the command delay cannot run out
 * between two of them.
 *
 * @param {MatterbridgeEndpoint} endpoint The endpoint.
 * @param {readonly (readonly [string, string, unknown])[]} writes The cluster name, the attribute name and the value of each write.
 * @returns {Promise<void>} Resolves when the changes are announced.
 */
async function writeTogetherAsController(endpoint: MatterbridgeEndpoint, writes: readonly (readonly [cluster: string, attribute: string, value: unknown])[]): Promise<void> {
  const announcements: (() => void)[] = [];
  for (const [cluster, attribute, value] of writes) {
    const previous: unknown = endpoint.getAttribute(cluster, attribute);
    await endpoint.setAttribute(cluster, attribute, value as never);
    const events = endpoint.eventsOf(cluster.charAt(0).toLowerCase() + cluster.slice(1)) as Record<string, { emit: (...parameters: unknown[]) => void } | undefined>;
    announcements.push(() => events[`${attribute}$Changed`]?.emit(value, previous, online));
  }
  for (const announce of announcements) announce();
}

/**
 * Write an attribute the way a controller does: the value lands, then the change is announced with a fabric
 *
 * @param {MatterbridgeEndpoint} endpoint The endpoint.
 * @param {string} cluster The cluster name.
 * @param {string} attribute The attribute name.
 * @param {unknown} value The value to write.
 * @returns {Promise<void>} Resolves when the change is announced.
 */
async function writeAsController(endpoint: MatterbridgeEndpoint, cluster: string, attribute: string, value: unknown): Promise<void> {
  await writeTogetherAsController(endpoint, [[cluster, attribute, value]]);
}

await setupTest('DaikinAccessory', false);

describe('DaikinAccessory', () => {
  beforeAll(async () => {
    await createTestEnvironment();
    await createServerNode(6101);
    await startServerNode();
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterAll(async () => {
    await stopServerNode();
    vi.restoreAllMocks();
  });

  describe('a unit that heats and cools, with fan steps and swing switches', () => {
    let client: FakeClient;
    let accessory: DaikinAccessory;

    test('should create the air conditioner and one switch for each swing axis', async () => {
      client = createFakeClient();
      // Longer than a slow machine takes between two writes of a test, so that a command only goes out when a test sends it.
      accessory = new DaikinAccessory({ config: createDeviceConfig(), capabilities: createCapabilities(), client, log, vendorId, commandDelayInMs: 500 });
      expect(accessory.endpoints).toHaveLength(3);
      // The name in Matterbridge is made of the MAC address, so that the identity of the device in Matter never changes: the name given is its label.
      expect(accessory.endpoint.deviceName).toBe(`Daikin ${macOf('Living Room')}`);
      expect(accessory.verticalSwitch?.deviceName).toBe(`Daikin ${macOf('Living Room')} Vertical Swing`);
      expect(labelOf(accessory.endpoint)).toBe('Living Room');
      expect(labelOf(accessory.verticalSwitch)).toBe('Living Room Vertical Swing');
      expect(labelOf(accessory.horizontalSwitch)).toBe('Living Room Horizontal Swing');
      // The serial number is the MAC address of the adapter, with a dash and a letter on each endpoint beside the air conditioner.
      expect(accessory.endpoint.serialNumber).toBe(macOf('Living Room'));
      expect(accessory.verticalSwitch?.serialNumber).toMatch(new RegExp(`^${macOf('Living Room')}-[A-Z]$`));
      expect(accessory.getStatus()).toEqual({ isReachable: false, lastError: undefined, state: undefined });
      await addAccessory(accessory);
      expect(accessory.endpoint.getAttribute(BridgedDeviceBasicInformation, 'nodeLabel')).toBe('Living Room');
      expect(accessory.endpoint.getAttribute(FanControl, 'speedMax')).toBe(6);
      expect(accessory.endpoint.getAttribute(FanControl, 'fanModeSequence')).toBe(FanControl.FanModeSequence.OffLowMedHighAuto);
      expect(accessory.endpoint.getAttribute(Thermostat, 'minHeatSetpointLimit')).toBe(1000);
      expect(accessory.endpoint.getAttribute(Thermostat, 'maxCoolSetpointLimit')).toBe(3200);
    });

    test('should write the state of the unit to Matter when it is read', async () => {
      expect(await accessory.refresh()).toBe(true);
      const { endpoint } = accessory;
      expect(endpoint.getAttribute(BridgedDeviceBasicInformation, 'reachable')).toBe(true);
      expect(endpoint.getAttribute(OnOff, 'onOff')).toBe(true);
      expect(endpoint.getAttribute(Thermostat, 'systemMode')).toBe(Thermostat.SystemMode.Cool);
      expect(endpoint.getAttribute(Thermostat, 'occupiedCoolingSetpoint')).toBe(2400);
      expect(endpoint.getAttribute(Thermostat, 'localTemperature')).toBe(2650);
      expect(endpoint.getAttribute(Thermostat, 'thermostatRunningState')).toMatchObject({ cool: true, heat: false, fan: true });
      // level3 is the fourth of silent, level1 to level5.
      expect(endpoint.getAttribute(FanControl, 'percentSetting')).toBe(66);
      expect(endpoint.getAttribute(FanControl, 'percentCurrent')).toBe(66);
      expect(endpoint.getAttribute(FanControl, 'speedSetting')).toBe(4);
      expect(endpoint.getAttribute(FanControl, 'speedCurrent')).toBe(4);
      expect(endpoint.getAttribute(FanControl, 'fanMode')).toBe(FanControl.FanMode.Medium);
      expect(accessory.verticalSwitch?.getAttribute(OnOff, 'onOff')).toBe(true);
      expect(accessory.horizontalSwitch?.getAttribute(OnOff, 'onOff')).toBe(false);
      // The switches take the place of the rocking of the fan control.
      expect(endpoint.hasAttributeServer(FanControl, 'rockSupport')).toBe(false);
      expect(endpoint.hasAttributeServer(FanControl, 'rockSetting')).toBe(false);
      expect(accessory.getStatus()).toMatchObject({ isReachable: true, state: { mode: 'cool' } });
      expect(client.setState).not.toHaveBeenCalled();
    });

    test('should report a unit that is off as off, and auto as a fan mode', async () => {
      Object.assign(client.state, { power: false, fanSpeed: 'auto', swingMode: 'off' });
      await accessory.refresh();
      expect(accessory.endpoint.getAttribute(OnOff, 'onOff')).toBe(false);
      expect(accessory.endpoint.getAttribute(Thermostat, 'systemMode')).toBe(Thermostat.SystemMode.Off);
      expect(accessory.endpoint.getAttribute(Thermostat, 'thermostatRunningState')).toMatchObject({ cool: false, fan: false });
      expect(accessory.endpoint.getAttribute(FanControl, 'fanMode')).toBe(FanControl.FanMode.Auto);
      expect(accessory.endpoint.getAttribute(FanControl, 'percentSetting')).toBeNull();
      expect(accessory.verticalSwitch?.getAttribute(OnOff, 'onOff')).toBe(false);
    });

    test('should ask the unit what it accepts now', async () => {
      expect(accessory.capabilities).toEqual(createCapabilities());
      const now = createCapabilities({ modes: ['cool'] });
      client.getCapabilities.mockResolvedValueOnce(now);
      expect(await accessory.readCapabilities()).toBe(now);
      client.getCapabilities.mockRejectedValueOnce(new DaikinError('timed out', 504));
      await expect(accessory.readCapabilities()).rejects.toThrow('timed out');
      expect(await accessory.refresh()).toBe(true);
    });

    test('should take a new name as the label of each endpoint, and keep everything else', async () => {
      await accessory.updateConfig(createDeviceConfig({ name: 'Lounge', macAddress: macOf('Living Room') }));
      expect(accessory.name).toBe('Lounge');
      expect(log.info).toHaveBeenCalledWith('"Living Room" is now named "Lounge"');
      expect(accessory.endpoint.getAttribute(BridgedDeviceBasicInformation, 'nodeLabel')).toBe('Lounge');
      expect(accessory.verticalSwitch?.getAttribute(BridgedDeviceBasicInformation, 'nodeLabel')).toBe('Lounge Vertical Swing');
      expect(accessory.endpoint.deviceName).toBe(`Daikin ${macOf('Living Room')}`);
      // The same name again is no change.
      vi.mocked(log.info).mockClear();
      await accessory.updateConfig(createDeviceConfig({ name: 'Lounge', macAddress: macOf('Living Room') }));
      expect(log.info).not.toHaveBeenCalled();
      await accessory.updateConfig(createDeviceConfig());
      expect(accessory.endpoint.getAttribute(BridgedDeviceBasicInformation, 'nodeLabel')).toBe('Living Room');
    });

    test('should keep the settings that decide its endpoints when the stored ones change, and take the others', async () => {
      await accessory.updateConfig(createDeviceConfig({ fanControl: 'hidden', fanSpeedWhenHidden: 'level1', swingControl: 'hidden', swingModeWhenHidden: 'off' }));
      await writeAsController(accessory.endpoint, 'OnOff', 'onOff', true);
      await accessory.flushCommands();
      // The fan control and the switches stay, so no fixed fan speed or swing mode goes with the command.
      expect(client.setState).toHaveBeenLastCalledWith({ power: true });
      await accessory.updateConfig(createDeviceConfig());
    });

    test('should ignore the changes it makes itself', async () => {
      accessory.endpoint.eventsOf('onOff').onOff$Changed?.emit(true, false, offline);
      await accessory.flushCommands();
      expect(client.setState).not.toHaveBeenCalled();
    });

    test('should turn the unit on and off when a controller does', async () => {
      await writeAsController(accessory.endpoint, 'OnOff', 'onOff', true);
      await accessory.flushCommands();
      expect(client.setState).toHaveBeenCalledWith({ power: true });
      // The state is read back after a command. The sensors of the last poll go with it.
      expect(client.getState).toHaveBeenCalledTimes(1);
      expect(client.getSensors).not.toHaveBeenCalled();
      expect(accessory.endpoint.getAttribute(Thermostat, 'systemMode')).toBe(Thermostat.SystemMode.Cool);

      await writeAsController(accessory.endpoint, 'Thermostat', 'systemMode', Thermostat.SystemMode.Off);
      await accessory.flushCommands();
      expect(client.setState).toHaveBeenLastCalledWith({ power: false });
      expect(accessory.endpoint.getAttribute(OnOff, 'onOff')).toBe(false);
    });

    test('should stay off when a controller sends off and then a mode, whether the unit was off or on', async () => {
      const { Cool, Heat, Off } = Thermostat.SystemMode;
      // The unit is off, so the off command changes no attribute: the mode is the only change.
      expect(accessory.endpoint.getAttribute(OnOff, 'onOff')).toBe(false);
      await accessory.endpoint.invokeBehaviorCommand('onOff', 'off');
      await writeAsController(accessory.endpoint, 'Thermostat', 'systemMode', Cool);
      await accessory.flushCommands();
      expect(client.setState).toHaveBeenCalledExactlyOnceWith({ power: false, mode: 'cool' });
      expect(client.state.power).toBe(false);
      expect(accessory.endpoint.getAttribute(Thermostat, 'systemMode')).toBe(Off);

      // Off holds for the command it is sent with alone: a mode picked later turns the unit on.
      await writeAsController(accessory.endpoint, 'Thermostat', 'systemMode', Cool);
      await accessory.flushCommands();
      expect(client.setState).toHaveBeenLastCalledWith({ power: true, mode: 'cool' });

      await writeAsController(accessory.endpoint, 'OnOff', 'onOff', false);
      await writeAsController(accessory.endpoint, 'Thermostat', 'systemMode', Heat);
      await accessory.flushCommands();
      expect(client.setState).toHaveBeenLastCalledWith({ power: false, mode: 'heat' });
      expect(accessory.endpoint.getAttribute(Thermostat, 'systemMode')).toBe(Off);

      // On after off turns the unit on.
      await accessory.endpoint.invokeBehaviorCommand('onOff', 'off');
      await writeAsController(accessory.endpoint, 'OnOff', 'onOff', true);
      await writeAsController(accessory.endpoint, 'Thermostat', 'systemMode', Cool);
      await accessory.flushCommands();
      expect(client.setState).toHaveBeenLastCalledWith({ power: true, mode: 'cool' });

      // An off command on a unit that is on is taken from the attribute it changes, not from the command.
      vi.mocked(client.setState).mockClear();
      await accessory.endpoint.executeCommandHandler('OnOff.off', {}, 'onOff', { onOff: true } as never, accessory.endpoint);
      await accessory.flushCommands();
      expect(client.setState).not.toHaveBeenCalled();
      Object.assign(client.state, { power: false });
      await accessory.refresh();
    });

    test('should send a mode and its setpoint as one command', async () => {
      await writeAsController(accessory.endpoint, 'Thermostat', 'occupiedHeatingSetpoint', 2230);
      await writeAsController(accessory.endpoint, 'Thermostat', 'systemMode', Thermostat.SystemMode.Heat);
      await accessory.flushCommands();
      expect(client.setState).toHaveBeenCalledTimes(1);
      // 22.3 °C is rounded to the unit's half degree step.
      expect(client.setState).toHaveBeenCalledWith({ power: true, mode: 'heat', targetTemperatureInC: 22.5 });
      expect(accessory.endpoint.getAttribute(Thermostat, 'systemMode')).toBe(Thermostat.SystemMode.Heat);
      expect(accessory.endpoint.getAttribute(Thermostat, 'occupiedHeatingSetpoint')).toBe(2250);
      expect(accessory.endpoint.getAttribute(Thermostat, 'thermostatRunningState')).toMatchObject({ heat: true, cool: false });
    });

    test('should drop a setpoint of a mode the unit is not in', async () => {
      await writeAsController(accessory.endpoint, 'Thermostat', 'occupiedCoolingSetpoint', 2600);
      await accessory.flushCommands();
      expect(client.setState).not.toHaveBeenCalled();
    });

    test('should use the setpoint that moved when the unit is in auto', async () => {
      await writeAsController(accessory.endpoint, 'Thermostat', 'systemMode', Thermostat.SystemMode.Auto);
      await accessory.flushCommands();
      expect(client.setState).toHaveBeenLastCalledWith({ power: true, mode: 'auto' });
      // The unit holds one setpoint, which both Matter setpoints show.
      expect(accessory.endpoint.getAttribute(Thermostat, 'occupiedCoolingSetpoint')).toBe(2250);
      expect(accessory.endpoint.getAttribute(Thermostat, 'occupiedHeatingSetpoint')).toBe(2250);

      await writeAsController(accessory.endpoint, 'Thermostat', 'occupiedCoolingSetpoint', 2400);
      await accessory.flushCommands();
      expect(client.setState).toHaveBeenLastCalledWith({ targetTemperatureInC: 24 });
      expect(accessory.endpoint.getAttribute(Thermostat, 'occupiedHeatingSetpoint')).toBe(2400);
      // Indoors is 26.5 °C, above the setpoint.
      expect(accessory.endpoint.getAttribute(Thermostat, 'thermostatRunningState')).toMatchObject({ cool: true, heat: false });

      client.sensors.indoorTemperatureInC = 20;
      await accessory.refresh();
      expect(accessory.endpoint.getAttribute(Thermostat, 'thermostatRunningState')).toMatchObject({ cool: false, heat: true });
      client.sensors.indoorTemperatureInC = null;
      await accessory.refresh();
      expect(accessory.endpoint.getAttribute(Thermostat, 'thermostatRunningState')).toMatchObject({ cool: false, heat: false });
      // A room temperature the unit does not give is no value in Matter, not the last one it gave.
      expect(accessory.endpoint.getAttribute(Thermostat, 'localTemperature')).toBeNull();
      client.sensors.indoorTemperatureInC = 26.5;
      await accessory.refresh();
      expect(accessory.endpoint.getAttribute(Thermostat, 'localTemperature')).toBe(2650);
    });

    test('should map the dry and fan modes and leave their setpoint alone', async () => {
      await writeAsController(accessory.endpoint, 'Thermostat', 'systemMode', Thermostat.SystemMode.Dry);
      await accessory.flushCommands();
      expect(client.setState).toHaveBeenLastCalledWith({ power: true, mode: 'dehumidify' });
      client.state.targetTemperatureInC = null;
      await accessory.refresh();
      expect(accessory.endpoint.getAttribute(Thermostat, 'systemMode')).toBe(Thermostat.SystemMode.Dry);
      expect(accessory.endpoint.getAttribute(Thermostat, 'occupiedCoolingSetpoint')).toBe(2400);

      await writeAsController(accessory.endpoint, 'Thermostat', 'systemMode', Thermostat.SystemMode.FanOnly);
      await writeAsController(accessory.endpoint, 'Thermostat', 'occupiedCoolingSetpoint', 2500);
      await accessory.flushCommands();
      expect(client.setState).toHaveBeenLastCalledWith({ power: true, mode: 'fan' });
      expect(accessory.endpoint.getAttribute(Thermostat, 'systemMode')).toBe(Thermostat.SystemMode.FanOnly);
    });

    test('should ignore a system mode the unit has no mode for', async () => {
      await writeAsController(accessory.endpoint, 'Thermostat', 'systemMode', Thermostat.SystemMode.Sleep);
      await accessory.flushCommands();
      expect(client.setState).not.toHaveBeenCalled();
      expect(accessory.endpoint.getAttribute(Thermostat, 'systemMode')).toBe(Thermostat.SystemMode.FanOnly);
    });

    test('should set the fan speed from a percent, a speed and a fan mode', async () => {
      await writeAsController(accessory.endpoint, 'FanControl', 'percentSetting', 100);
      await accessory.flushCommands();
      expect(client.setState).toHaveBeenLastCalledWith({ fanSpeed: 'level5' });
      expect(accessory.endpoint.getAttribute(FanControl, 'speedSetting')).toBe(6);

      await writeAsController(accessory.endpoint, 'FanControl', 'percentSetting', 10);
      await accessory.flushCommands();
      expect(client.setState).toHaveBeenLastCalledWith({ fanSpeed: 'silent' });
      // 10 % snaps to the percent that stands for the first of six steps.
      expect(accessory.endpoint.getAttribute(FanControl, 'percentSetting')).toBe(16);
      expect(accessory.endpoint.getAttribute(FanControl, 'fanMode')).toBe(FanControl.FanMode.Low);

      await writeAsController(accessory.endpoint, 'FanControl', 'fanMode', FanControl.FanMode.Auto);
      await accessory.flushCommands();
      expect(client.setState).toHaveBeenLastCalledWith({ fanSpeed: 'auto' });
      expect(accessory.endpoint.getAttribute(FanControl, 'fanMode')).toBe(FanControl.FanMode.Auto);

      // A fan mode sets the middle percent of its third, 17, 50 or 84 %, which goes to the nearest speed as any percent does.
      await writeAsController(accessory.endpoint, 'FanControl', 'fanMode', FanControl.FanMode.High);
      await accessory.flushCommands();
      expect(client.setState).toHaveBeenLastCalledWith({ fanSpeed: 'level4' });
      await writeAsController(accessory.endpoint, 'FanControl', 'fanMode', FanControl.FanMode.Low);
      await accessory.flushCommands();
      expect(client.setState).toHaveBeenLastCalledWith({ fanSpeed: 'silent' });
      await writeAsController(accessory.endpoint, 'FanControl', 'fanMode', FanControl.FanMode.Medium);
      await accessory.flushCommands();
      expect(client.setState).toHaveBeenLastCalledWith({ fanSpeed: 'level2' });
    });

    test('should set the slowest speed when a controller turns the fan off', async () => {
      await writeAsController(accessory.endpoint, 'FanControl', 'percentSetting', 0);
      await accessory.flushCommands();
      expect(client.setState).toHaveBeenLastCalledWith({ fanSpeed: 'silent' });
      expect(accessory.endpoint.getAttribute(FanControl, 'percentSetting')).toBe(16);
      expect(accessory.endpoint.getAttribute(FanControl, 'speedSetting')).toBe(1);
      expect(accessory.endpoint.getAttribute(FanControl, 'fanMode')).toBe(FanControl.FanMode.Low);

      await writeAsController(accessory.endpoint, 'FanControl', 'percentSetting', 100);
      await writeAsController(accessory.endpoint, 'FanControl', 'fanMode', FanControl.FanMode.Off);
      await accessory.flushCommands();
      expect(client.setState).toHaveBeenLastCalledWith({ fanSpeed: 'silent' });
      expect(accessory.endpoint.getAttribute(FanControl, 'fanMode')).toBe(FanControl.FanMode.Low);
    });

    test('should swing on each axis from its own switch', async () => {
      if (accessory.verticalSwitch === undefined || accessory.horizontalSwitch === undefined) throw new Error('The swing switches are missing');
      await writeAsController(accessory.horizontalSwitch, 'OnOff', 'onOff', true);
      await accessory.flushCommands();
      expect(client.setState).toHaveBeenLastCalledWith({ swingMode: 'horizontal' });

      await writeAsController(accessory.verticalSwitch, 'OnOff', 'onOff', true);
      await accessory.flushCommands();
      expect(client.setState).toHaveBeenLastCalledWith({ swingMode: 'both' });
      expect(accessory.horizontalSwitch.getAttribute(OnOff, 'onOff')).toBe(true);

      await writeAsController(accessory.verticalSwitch, 'OnOff', 'onOff', false);
      await writeAsController(accessory.horizontalSwitch, 'OnOff', 'onOff', false);
      await accessory.flushCommands();
      expect(client.setState).toHaveBeenCalledTimes(3);
      expect(client.setState).toHaveBeenLastCalledWith({ swingMode: 'off' });

      accessory.verticalSwitch.eventsOf('onOff').onOff$Changed?.emit(true, false, offline);
      await accessory.flushCommands();
      expect(client.setState).toHaveBeenCalledTimes(3);
    });

    test('should send the writes of a controller together after the command delay', async () => {
      await writeTogetherAsController(accessory.endpoint, [
        ['Thermostat', 'systemMode', Thermostat.SystemMode.Cool],
        ['Thermostat', 'occupiedCoolingSetpoint', 2100],
        ['FanControl', 'percentSetting', 50],
      ]);
      expect(client.setState).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(client.setState).toHaveBeenCalled(), { timeout: 5000 });
      expect(client.setState).toHaveBeenCalledTimes(1);
      expect(client.setState).toHaveBeenCalledWith({ power: true, mode: 'cool', targetTemperatureInC: 21, fanSpeed: 'level2' });
      await accessory.refresh();
      expect(accessory.endpoint.getAttribute(Thermostat, 'occupiedCoolingSetpoint')).toBe(2100);
    });

    test('should not overwrite what a controller wrote while the unit was answering', async () => {
      let release: () => void = () => {};
      client.getSensors.mockImplementationOnce(
        async (): Promise<DaikinSensors> =>
          new Promise((resolve) => {
            release = (): void => resolve({ ...client.sensors });
          }),
      );
      const reading = accessory.refresh();
      await vi.waitFor(() => expect(client.getSensors).toHaveBeenCalled());
      await writeAsController(accessory.endpoint, 'FanControl', 'percentSetting', 100);
      release();
      expect(await reading).toBe(true);
      // The read did not put 50 % back before the command was sent.
      expect(accessory.endpoint.getAttribute(FanControl, 'percentSetting')).toBe(100);
      await accessory.flushCommands();
      expect(client.setState).toHaveBeenCalledWith({ fanSpeed: 'level5' });
    });

    test('should log a command the unit did not take and read its state back', async () => {
      client.setState.mockRejectedValueOnce(new DaikinError('Daikin command failed (ret=PARAM NG)', 502));
      client.setState.mockRejectedValueOnce('no reason');
      await writeAsController(accessory.endpoint, 'Thermostat', 'occupiedCoolingSetpoint', 2800);
      await accessory.flushCommands();
      expect(log.error).toHaveBeenCalledWith(expect.stringContaining('ret=PARAM NG'));
      expect(accessory.endpoint.getAttribute(Thermostat, 'occupiedCoolingSetpoint')).toBe(2100);
      await writeAsController(accessory.endpoint, 'Thermostat', 'occupiedCoolingSetpoint', 2800);
      await accessory.flushCommands();
      expect(log.error).toHaveBeenCalledWith(expect.stringContaining('no reason'));
    });

    test('should report the unit as unreachable after two failed reads, and as reachable when it answers again', async () => {
      client.getState.mockRejectedValueOnce(new DaikinError('timed out', 504));
      expect(await accessory.refresh()).toBe(false);
      expect(accessory.getStatus()).toMatchObject({ isReachable: true, lastError: 'timed out' });
      client.getState.mockRejectedValueOnce('gone');
      expect(await accessory.refresh()).toBe(false);
      expect(accessory.getStatus()).toMatchObject({ isReachable: false, lastError: 'gone' });
      expect(accessory.endpoint.getAttribute(BridgedDeviceBasicInformation, 'reachable')).toBe(false);
      expect(accessory.verticalSwitch?.getAttribute(BridgedDeviceBasicInformation, 'reachable')).toBe(false);
      client.getState.mockRejectedValueOnce(new DaikinError('timed out', 504));
      expect(await accessory.refresh()).toBe(false);

      expect(await accessory.refresh()).toBe(true);
      expect(accessory.getStatus()).toMatchObject({ isReachable: true, lastError: undefined });
      expect(accessory.endpoint.getAttribute(BridgedDeviceBasicInformation, 'reachable')).toBe(true);
    });

    test('should keep reading when its reachability cannot be written to Matter', async () => {
      const updateAttribute = vi.spyOn(accessory.endpoint, 'updateAttribute').mockRejectedValueOnce(new Error('endpoint is gone'));
      client.getState.mockRejectedValueOnce(new DaikinError('timed out', 504)).mockRejectedValueOnce(new DaikinError('timed out', 504));
      expect(await accessory.refresh()).toBe(false);
      expect(await accessory.refresh()).toBe(false);
      expect(log.debug).toHaveBeenCalledWith(expect.stringContaining('endpoint is gone'));
      updateAttribute.mockRestore();
      expect(await accessory.refresh()).toBe(true);
    });

    test('should keep reading when a state cannot be written to Matter', async () => {
      const updateAttribute = vi.spyOn(accessory.endpoint, 'updateAttribute').mockRejectedValueOnce(new Error('constraint')).mockRejectedValueOnce('odd');
      expect(await accessory.refresh()).toBe(true);
      expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('constraint'));
      expect(await accessory.refresh()).toBe(true);
      expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('odd'));
      updateAttribute.mockRestore();
    });

    test('should use a new client after the address changed, and dispose of the previous one', async () => {
      const next = createFakeClient({ power: false });
      client.dispose.mockRejectedValueOnce(new Error('already closed'));
      await accessory.updateConnection(createDeviceConfig({ host: '192.168.1.60' }), next);
      expect(client.dispose).toHaveBeenCalled();
      await accessory.refresh();
      expect(next.getState).toHaveBeenCalled();
      expect(accessory.endpoint.getAttribute(OnOff, 'onOff')).toBe(false);
      client = next;
    });

    test('should stop reading and sending once it is disposed', async () => {
      await writeAsController(accessory.endpoint, 'OnOff', 'onOff', true);
      client.dispose.mockRejectedValueOnce('odd');
      await accessory.dispose();
      expect(client.dispose).toHaveBeenCalled();
      await writeAsController(accessory.endpoint, 'OnOff', 'onOff', false);
      await accessory.flushCommands();
      expect(await accessory.refresh()).toBe(false);
      expect(client.setState).not.toHaveBeenCalled();
    });
  });

  describe('a command the adapter does not answer', () => {
    const capabilities = createCapabilities({ specialModes: { auto: [], dehumidify: [], cool: ['powerful'], heat: [], fan: [] } });
    const timeout = new DaikinError('timed out', 504);
    let client: FakeClient;
    let accessory: DaikinAccessory;

    /**
     * Add an accessory that was read once
     *
     * @param {string} name The name of the device.
     * @param {readonly number[]} [commandRetryDelaysInMs] The waits before the retries. Defaults to the accessory's own.
     * @returns {Promise<void>} Resolves when the accessory is read.
     */
    async function start(name: string, commandRetryDelaysInMs?: readonly number[]): Promise<void> {
      client = createFakeClient({}, capabilities);
      const config = createDeviceConfig({ name, modeControl: 'switches', modeSwitches: ['dehumidify'], specialModeSwitches: ['powerful'] });
      accessory = new DaikinAccessory({ config, capabilities, client, log, vendorId, commandDelayInMs: 50, commandRetryDelaysInMs });
      await addAccessory(accessory);
      await accessory.refresh();
      vi.clearAllMocks();
    }

    /**
     * Wait until a retry is announced
     *
     * @returns {Promise<void>} Resolves when the accessory waits for a retry.
     */
    async function waitForRetry(): Promise<void> {
      await vi.waitFor(() => expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('trying again')), { timeout: 5000 });
    }

    afterEach(async () => {
      await accessory.dispose();
    });

    test('should send the command again until the adapter takes it', async () => {
      await start('Retry', [1, 2]);
      client.setState.mockRejectedValueOnce(new DaikinConnectionError('refused')).mockRejectedValueOnce(timeout);
      await writeAsController(accessory.endpoint, 'OnOff', 'onOff', false);
      await accessory.flushCommands();
      expect(client.setState.mock.calls).toEqual([[{ power: false }], [{ power: false }], [{ power: false }]]);
      expect(log.warn).toHaveBeenCalledWith('"Retry" did not take {"power":false}: refused: trying again in 0.001 s');
      expect(log.error).not.toHaveBeenCalled();
      expect(client.state.power).toBe(false);
    });

    test('should give up after the last retry, drop the command and read the state back', async () => {
      await start('Give Up', [1, 1]);
      client.setState.mockRejectedValueOnce(timeout).mockRejectedValueOnce(timeout).mockRejectedValueOnce(timeout);
      await writeAsController(accessory.endpoint, 'OnOff', 'onOff', false);
      await accessory.flushCommands();
      expect(client.setState).toHaveBeenCalledTimes(3);
      expect(log.error).toHaveBeenCalledWith('"Give Up" did not take {"power":false}: timed out: giving up after 3 attempts');
      expect(accessory.endpoint.getAttribute(OnOff, 'onOff')).toBe(true);
      // The next command does not bring it back.
      await writeAsController(accessory.endpoint, 'Thermostat', 'occupiedCoolingSetpoint', 2200);
      await accessory.flushCommands();
      expect(client.setState).toHaveBeenLastCalledWith({ targetTemperatureInC: 22 });
    });

    test('should retry a special mode', async () => {
      await start('Special', [1]);
      const powerful = accessory.specialModeSwitches.get('powerful');
      if (powerful === undefined) throw new Error('The powerful switch is missing');
      client.setSpecialMode.mockRejectedValueOnce(timeout);
      await writeAsController(powerful, 'OnOff', 'onOff', true);
      await accessory.flushCommands();
      expect(client.setSpecialMode).toHaveBeenCalledTimes(2);
      expect(client.state.specialModes).toEqual(['powerful']);
    });

    test('should send a new command at once, along with the one that waits for a retry', async () => {
      await start('Merge', [60_000]);
      client.setState.mockRejectedValueOnce(timeout);
      await writeAsController(accessory.endpoint, 'OnOff', 'onOff', false);
      await waitForRetry();
      // The timer of the new command ends the wait.
      await writeAsController(accessory.endpoint, 'Thermostat', 'occupiedCoolingSetpoint', 2300);
      await vi.waitFor(() => expect(client.setState).toHaveBeenCalledTimes(2), { timeout: 5000 });
      expect(client.setState).toHaveBeenLastCalledWith({ power: false, targetTemperatureInC: 23 });
    });

    test('should keep a command that fails its last attempt when a new one came in meanwhile', async () => {
      await start('Overlap', []);
      let fail: () => void = () => {};
      client.setState.mockImplementationOnce(
        async () =>
          new Promise((_resolve, reject) => {
            fail = (): void => reject(timeout);
          }),
      );
      const dry = getModeSwitch(accessory, 'dehumidify');
      await writeAsController(dry, 'OnOff', 'onOff', true);
      await vi.waitFor(() => expect(client.setState).toHaveBeenCalledTimes(1), { timeout: 5000 });
      // Turned off again while the unit is being asked for the mode, which it leaves for cooling.
      await writeAsController(dry, 'OnOff', 'onOff', false);
      fail();
      await vi.waitFor(() => expect(client.setState).toHaveBeenCalledTimes(2), { timeout: 5000 });
      expect(client.setState).toHaveBeenLastCalledWith({ power: true, mode: 'cool' });
      expect(log.error).not.toHaveBeenCalled();
    });

    test('should stop retrying when it is disposed', async () => {
      await start('Gone', [60_000]);
      client.setState.mockRejectedValueOnce(timeout);
      await writeAsController(accessory.endpoint, 'OnOff', 'onOff', false);
      await waitForRetry();
      await accessory.dispose();
      expect(client.setState).toHaveBeenCalledTimes(1);
    });
  });

  describe('a unit that only cools, with a percent fan and hidden swing', () => {
    let client: FakeClient;
    let accessory: DaikinAccessory;
    const capabilities = createCapabilities({
      modes: ['auto', 'dehumidify', 'cool', 'fan'],
      fanSpeeds: ['level1', 'level2', 'level3'],
      swingModes: ['off', 'vertical'],
      targetTemperaturesInC: { auto: null, dehumidify: null, cool: null, heat: null, fan: null },
    });

    test('should create a cooling thermostat with a percent fan and no switch', async () => {
      client = createFakeClient({ mode: 'auto', fanSpeed: 'auto', targetTemperatureInC: 40 }, capabilities);
      const config = createDeviceConfig({ name: 'Bedroom', fanControl: 'percent', swingControl: 'hidden', swingModeWhenHidden: 'vertical' });
      accessory = new DaikinAccessory({ config, capabilities, client, log, vendorId });
      expect(accessory.endpoints).toHaveLength(1);
      await addAccessory(accessory);
      expect(accessory.endpoint.getAttribute(FanControl, 'fanModeSequence')).toBe(FanControl.FanModeSequence.OffLowMedHigh);
      expect(accessory.endpoint.hasAttributeServer(FanControl, 'speedMax')).toBe(false);
      expect(accessory.endpoint.hasAttributeServer(Thermostat, 'occupiedHeatingSetpoint')).toBe(false);
      // A unit that reports no range gets 16 to 32 °C.
      expect(accessory.endpoint.getAttribute(Thermostat, 'maxCoolSetpointLimit')).toBe(3200);
    });

    test('should show auto as cool, clamp a setpoint to the limits and leave a fan speed it cannot show', async () => {
      await accessory.refresh();
      expect(accessory.endpoint.getAttribute(Thermostat, 'systemMode')).toBe(Thermostat.SystemMode.Cool);
      expect(accessory.endpoint.getAttribute(Thermostat, 'occupiedCoolingSetpoint')).toBe(3200);
      expect(accessory.endpoint.getAttribute(FanControl, 'percentSetting')).toBe(0);
      client.state.fanSpeed = 'level2';
      await accessory.refresh();
      expect(accessory.endpoint.getAttribute(FanControl, 'percentSetting')).toBe(66);
      expect(accessory.endpoint.getAttribute(FanControl, 'fanMode')).toBe(FanControl.FanMode.Medium);
    });

    test('should set the slowest speed of a unit without auto when a controller turns the fan off', async () => {
      await writeAsController(accessory.endpoint, 'FanControl', 'percentSetting', 0);
      await accessory.flushCommands();
      expect(client.setState).toHaveBeenCalledExactlyOnceWith({ fanSpeed: 'level1', swingMode: 'vertical' });
      expect(accessory.endpoint.getAttribute(FanControl, 'percentSetting')).toBe(33);
      expect(accessory.endpoint.getAttribute(FanControl, 'fanMode')).toBe(FanControl.FanMode.Low);
    });

    test('should send the fixed swing mode with every command', async () => {
      await writeAsController(accessory.endpoint, 'FanControl', 'percentSetting', 20);
      await accessory.flushCommands();
      expect(client.setState).toHaveBeenLastCalledWith({ fanSpeed: 'level1', swingMode: 'vertical' });

      await accessory.updateConfig(createDeviceConfig({ name: 'Bedroom', fanControl: 'percent', swingControl: 'hidden', swingModeWhenHidden: 'both' }));
      await writeAsController(accessory.endpoint, 'OnOff', 'onOff', false);
      await accessory.flushCommands();
      // The unit does not swing on both axes, so the fixed mode is left out.
      expect(client.setState).toHaveBeenLastCalledWith({ power: false });
      await accessory.dispose();
    });
  });

  describe('a unit that only heats, with a hidden fan', () => {
    test('should create a heating thermostat and send the fixed fan speed with every command', async () => {
      const capabilities = createCapabilities({ modes: ['heat', 'fan'], fanSpeeds: ['auto', 'level1'], swingModes: [] });
      const client = createFakeClient({ mode: 'heat', targetTemperatureInC: 20, swingMode: 'off' }, capabilities);
      const config = createDeviceConfig({ name: 'Study', fanControl: 'hidden', fanSpeedWhenHidden: 'level1' });
      const accessory = new DaikinAccessory({ config, capabilities, client, log, vendorId });
      expect(accessory.endpoints).toHaveLength(1);
      await addAccessory(accessory);
      expect(accessory.endpoint.hasClusterServer(FanControl)).toBe(false);
      expect(accessory.endpoint.hasAttributeServer(Thermostat, 'occupiedCoolingSetpoint')).toBe(false);
      await accessory.refresh();
      expect(accessory.endpoint.getAttribute(Thermostat, 'occupiedHeatingSetpoint')).toBe(2000);

      await writeAsController(accessory.endpoint, 'Thermostat', 'occupiedHeatingSetpoint', 2100);
      await accessory.flushCommands();
      expect(client.setState).toHaveBeenLastCalledWith({ targetTemperatureInC: 21, fanSpeed: 'level1' });

      await accessory.updateConfig(createDeviceConfig({ name: 'Study', fanControl: 'hidden', fanSpeedWhenHidden: 'level5' }));
      await writeAsController(accessory.endpoint, 'Thermostat', 'occupiedHeatingSetpoint', 2200);
      await accessory.flushCommands();
      // The fan control stays shown as the device was built, whatever is stored: no fixed fan speed goes with the setpoint.
      expect(client.setState).toHaveBeenLastCalledWith({ targetTemperatureInC: 22 });
      await accessory.dispose();
    });
  });

  describe('a unit with switches for its modes', () => {
    let client: FakeClient;
    let accessory: DaikinAccessory;

    test('should create one switch for each mode that is asked for and that the unit has', async () => {
      client = createFakeClient();
      const config = createDeviceConfig({ name: 'Den', fanControl: 'hidden', swingControl: 'hidden', modeControl: 'switches', modeSwitches: ['dehumidify', 'fan'] });
      accessory = new DaikinAccessory({ config, capabilities: createCapabilities(), client, log, vendorId });
      expect(accessory.endpoints).toHaveLength(3);
      expect(labelOf(getModeSwitch(accessory, 'dehumidify'))).toBe('Den Dry Mode');
      expect(labelOf(getModeSwitch(accessory, 'fan'))).toBe('Den Fan Mode');
      await addAccessory(accessory);
      await accessory.refresh();
      expect(getModeSwitch(accessory, 'dehumidify').getAttribute(OnOff, 'onOff')).toBe(false);
      expect(getModeSwitch(accessory, 'fan').getAttribute(OnOff, 'onOff')).toBe(false);

      const withoutDry = createCapabilities({ modes: ['cool', 'heat', 'fan'] });
      const other = new DaikinAccessory({ config: { ...config, name: 'Loft' }, capabilities: withoutDry, client: createFakeClient(), log, vendorId });
      expect([...other.modeSwitches.keys()]).toEqual(['fan']);
    });

    test('should put the unit in a mode from its switch, and show which mode the unit is in', async () => {
      const dry = getModeSwitch(accessory, 'dehumidify');
      const fan = getModeSwitch(accessory, 'fan');
      client.state.power = false;
      await accessory.refresh();
      await writeAsController(dry, 'OnOff', 'onOff', true);
      await accessory.flushCommands();
      expect(client.setState).toHaveBeenLastCalledWith({ power: true, mode: 'dehumidify' });
      expect(accessory.endpoint.getAttribute(Thermostat, 'systemMode')).toBe(Thermostat.SystemMode.Dry);
      expect(fan.getAttribute(OnOff, 'onOff')).toBe(false);

      await writeAsController(fan, 'OnOff', 'onOff', true);
      await accessory.flushCommands();
      expect(client.setState).toHaveBeenLastCalledWith({ power: true, mode: 'fan' });
      expect(fan.getAttribute(OnOff, 'onOff')).toBe(true);
      expect(dry.getAttribute(OnOff, 'onOff')).toBe(false);
    });

    test('should go back to cooling when the switch of the current mode is turned off', async () => {
      const dry = getModeSwitch(accessory, 'dehumidify');
      const fan = getModeSwitch(accessory, 'fan');
      await writeAsController(fan, 'OnOff', 'onOff', false);
      await accessory.flushCommands();
      expect(client.setState).toHaveBeenLastCalledWith({ mode: 'cool' });
      expect(accessory.endpoint.getAttribute(Thermostat, 'systemMode')).toBe(Thermostat.SystemMode.Cool);
      expect(accessory.endpoint.getAttribute(OnOff, 'onOff')).toBe(true);

      // Turned on and off again before anything was sent: the unit ends up cooling.
      await writeAsController(dry, 'OnOff', 'onOff', true);
      await writeAsController(dry, 'OnOff', 'onOff', false);
      await accessory.flushCommands();
      expect(client.setState).toHaveBeenLastCalledWith({ power: true, mode: 'cool' });
    });

    test('should send nothing when a switch is turned off after the unit left its mode, and show a unit that is off as off', async () => {
      const dry = getModeSwitch(accessory, 'dehumidify');
      await writeAsController(dry, 'OnOff', 'onOff', false);
      await accessory.flushCommands();
      expect(client.setState).not.toHaveBeenCalled();

      Object.assign(client.state, { power: false, mode: 'dehumidify' });
      await accessory.refresh();
      expect(dry.getAttribute(OnOff, 'onOff')).toBe(false);
      await accessory.dispose();
    });

    test('should go back to heating on a unit that only heats', async () => {
      const capabilities = createCapabilities({ modes: ['heat', 'fan'], swingModes: [], fanSpeeds: [] });
      const heater = createFakeClient({ mode: 'fan', targetTemperatureInC: null, swingMode: 'off' }, capabilities);
      const warm = new DaikinAccessory({
        config: createDeviceConfig({ name: 'Shed', modeControl: 'switches', modeSwitches: ['fan'] }),
        capabilities,
        client: heater,
        log,
        vendorId,
      });
      const fan = getModeSwitch(warm, 'fan');
      await addAccessory(warm);
      await warm.refresh();
      expect(fan.getAttribute(OnOff, 'onOff')).toBe(true);
      await writeAsController(fan, 'OnOff', 'onOff', false);
      await warm.flushCommands();
      expect(heater.setState).toHaveBeenLastCalledWith({ mode: 'heat' });
      await warm.dispose();
    });

    test('should turn the unit off when the switch of a mode it has no other to go back to is turned off', async () => {
      const unit = createFakeClient({ power: false });
      const config = createDeviceConfig({ name: 'Boathouse', fanControl: 'hidden', swingControl: 'hidden', modeControl: 'switches', modeSwitches: ['auto', 'cool', 'heat'] });
      const boathouse = new DaikinAccessory({ config, capabilities: createCapabilities(), client: unit, log, vendorId });
      expect([...boathouse.modeSwitches.values()].map((modeSwitch) => labelOf(modeSwitch))).toEqual(['Boathouse Auto Mode', 'Boathouse Cool Mode', 'Boathouse Heat Mode']);
      expect(boathouse.endpoints).toHaveLength(4);
      await addAccessory(boathouse);
      await boathouse.refresh();
      const heat = getModeSwitch(boathouse, 'heat');
      await writeAsController(heat, 'OnOff', 'onOff', true);
      await boathouse.flushCommands();
      expect(unit.setState).toHaveBeenLastCalledWith({ power: true, mode: 'heat' });
      expect(heat.getAttribute(OnOff, 'onOff')).toBe(true);
      expect(getModeSwitch(boathouse, 'cool').getAttribute(OnOff, 'onOff')).toBe(false);

      await writeAsController(heat, 'OnOff', 'onOff', false);
      await boathouse.flushCommands();
      expect(unit.setState).toHaveBeenLastCalledWith({ power: false });
      expect(boathouse.endpoint.getAttribute(Thermostat, 'systemMode')).toBe(Thermostat.SystemMode.Off);
      await boathouse.dispose();
    });
  });

  describe('a unit whose dry and fan modes take the place of thermostat modes', () => {
    test('should give a unit that only cools the heating its replacement needs, and run the replaced modes from the thermostat', async () => {
      const capabilities = createCapabilities({ modes: ['cool', 'dehumidify', 'fan'] });
      const client = createFakeClient({}, capabilities);
      const config = createDeviceConfig({ name: 'Orangery', modeReplacements: { dehumidify: 'heat', fan: 'auto' } });
      const accessory = new DaikinAccessory({ config, capabilities, client, log, vendorId });
      // The replacements are on the thermostat: no endpoint is added for them, only the two swing switches.
      expect(accessory.endpoints).toHaveLength(3);
      await addAccessory(accessory);
      await accessory.refresh();
      expect(accessory.endpoint.getAttribute(Thermostat, 'systemMode')).toBe(Thermostat.SystemMode.Cool);
      expect(accessory.endpoint.getAttribute(Thermostat, 'occupiedHeatingSetpoint')).toBeDefined();

      await writeAsController(accessory.endpoint, 'Thermostat', 'systemMode', Thermostat.SystemMode.Heat);
      await accessory.flushCommands();
      expect(client.setState).toHaveBeenLastCalledWith({ power: true, mode: 'dehumidify' });
      expect(accessory.endpoint.getAttribute(Thermostat, 'systemMode')).toBe(Thermostat.SystemMode.Heat);
      // Dry takes no setpoint, whatever it is shown as, so what was written is put back to what the setpoint showed.
      client.setState.mockClear();
      const heating: unknown = accessory.endpoint.getAttribute(Thermostat, 'occupiedHeatingSetpoint');
      await writeAsController(accessory.endpoint, 'Thermostat', 'occupiedHeatingSetpoint', 2300);
      await writeAsController(accessory.endpoint, 'Thermostat', 'occupiedHeatingSetpoint', 2200);
      await accessory.flushCommands();
      expect(client.setState).not.toHaveBeenCalled();
      expect(accessory.endpoint.getAttribute(Thermostat, 'occupiedHeatingSetpoint')).toBe(heating);

      await writeAsController(accessory.endpoint, 'Thermostat', 'systemMode', Thermostat.SystemMode.Auto);
      await accessory.flushCommands();
      expect(client.setState).toHaveBeenLastCalledWith({ power: true, mode: 'fan' });
      expect(accessory.endpoint.getAttribute(Thermostat, 'systemMode')).toBe(Thermostat.SystemMode.Auto);
      const cooling: unknown = accessory.endpoint.getAttribute(Thermostat, 'occupiedCoolingSetpoint');
      await writeAsController(accessory.endpoint, 'Thermostat', 'occupiedCoolingSetpoint', 2100);
      await accessory.flushCommands();
      expect(accessory.endpoint.getAttribute(Thermostat, 'occupiedCoolingSetpoint')).toBe(cooling);

      // The native modes stay as they are, for the apps that offer them.
      await writeAsController(accessory.endpoint, 'Thermostat', 'systemMode', Thermostat.SystemMode.Dry);
      await accessory.flushCommands();
      expect(client.setState).toHaveBeenLastCalledWith({ power: true, mode: 'dehumidify' });
      expect(accessory.endpoint.getAttribute(Thermostat, 'systemMode')).toBe(Thermostat.SystemMode.Heat);
      await accessory.dispose();
    });

    test('should give a mode of the unit the setpoint and the limits of the thermostat mode it is shown as', async () => {
      const ranges = { ...createCapabilities().targetTemperaturesInC, heat: null };
      const capabilities = createCapabilities({ modes: ['auto', 'cool', 'dehumidify', 'fan'], targetTemperaturesInC: ranges });
      const client = createFakeClient({ mode: 'auto', targetTemperatureInC: 24 }, capabilities);
      const config = createDeviceConfig({ name: 'Scullery', modeReplacements: { auto: 'heat' } });
      const accessory = new DaikinAccessory({ config, capabilities, client, log, vendorId });
      await addAccessory(accessory);
      await accessory.refresh();
      expect(accessory.endpoint.getAttribute(Thermostat, 'systemMode')).toBe(Thermostat.SystemMode.Heat);
      expect(accessory.endpoint.getAttribute(Thermostat, 'occupiedHeatingSetpoint')).toBe(2400);
      // The limits of auto, not those the unit reports for a heat mode it lacks.
      expect(accessory.endpoint.getAttribute(Thermostat, 'minHeatSetpointLimit')).toBe(1800);

      await writeAsController(accessory.endpoint, 'Thermostat', 'occupiedHeatingSetpoint', 2250);
      await accessory.flushCommands();
      expect(client.setState).toHaveBeenLastCalledWith({ targetTemperatureInC: 22.5 });

      await writeAsController(accessory.endpoint, 'Thermostat', 'systemMode', Thermostat.SystemMode.Cool);
      await accessory.flushCommands();
      await writeAsController(accessory.endpoint, 'Thermostat', 'systemMode', Thermostat.SystemMode.Heat);
      await accessory.flushCommands();
      expect(client.setState).toHaveBeenLastCalledWith({ power: true, mode: 'auto' });
      await accessory.dispose();
    });
  });

  describe('a unit with mode switches beside its mode replacements', () => {
    test('should run a mode from its switch and the thermostat mode that stands for it alike', async () => {
      const capabilities = createCapabilities({ modes: ['cool', 'dehumidify', 'fan'] });
      const client = createFakeClient({}, capabilities);
      const config = createDeviceConfig({ name: 'Belvedere', swingControl: 'hidden', modeControl: 'switches', modeSwitches: ['fan'], modeReplacements: { dehumidify: 'heat' } });
      const accessory = new DaikinAccessory({ config, capabilities, client, log, vendorId });
      expect([...accessory.modeSwitches.keys()]).toEqual(['fan']);
      await addAccessory(accessory);
      await accessory.refresh();
      const fan = getModeSwitch(accessory, 'fan');
      await writeAsController(fan, 'OnOff', 'onOff', true);
      await accessory.flushCommands();
      expect(client.setState).toHaveBeenLastCalledWith({ power: true, mode: 'fan' });
      expect(accessory.endpoint.getAttribute(Thermostat, 'systemMode')).toBe(Thermostat.SystemMode.FanOnly);

      await writeAsController(accessory.endpoint, 'Thermostat', 'systemMode', Thermostat.SystemMode.Heat);
      await accessory.flushCommands();
      expect(client.setState).toHaveBeenLastCalledWith({ power: true, mode: 'dehumidify' });
      expect(fan.getAttribute(OnOff, 'onOff')).toBe(false);
      await accessory.dispose();
    });
  });

  describe('a unit with a switch for the auto fan speed', () => {
    let client: FakeClient;
    let accessory: DaikinAccessory;

    test('should create the switch on a unit that has an auto fan speed, and show whether the fan is on auto', async () => {
      client = createFakeClient({ fanSpeed: 'auto' });
      const config = createDeviceConfig({ name: 'Nook', macAddress: 'A4:08:EA:CC:91:D4', swingControl: 'hidden', fanAutoControl: 'switch' });
      accessory = new DaikinAccessory({ config, capabilities: createCapabilities(), client, log, vendorId });
      expect(accessory.endpoints).toHaveLength(2);
      expect(labelOf(accessory.fanAutoSwitch)).toBe('Nook Auto Fan');
      await addAccessory(accessory);
      // The switch is beside the fan mode Auto.
      expect(accessory.endpoint.getAttribute(FanControl, 'fanModeSequence')).toBe(FanControl.FanModeSequence.OffLowMedHighAuto);
      await accessory.refresh();
      expect(accessory.fanAutoSwitch?.getAttribute(OnOff, 'onOff')).toBe(true);

      const manualOnly = createCapabilities({ fanSpeeds: ['level1', 'level2'] });
      expect(new DaikinAccessory({ config: { ...config, name: 'Manual' }, capabilities: manualOnly, client: createFakeClient(), log, vendorId }).fanAutoSwitch).toBeUndefined();
    });

    test('should go to a middle speed when auto is turned off and the fan was never seen at a speed of its own', async () => {
      if (accessory.fanAutoSwitch === undefined) throw new Error('The auto fan switch is missing');
      await writeAsController(accessory.fanAutoSwitch, 'OnOff', 'onOff', false);
      await accessory.flushCommands();
      // The fourth of silent, level1 to level5.
      expect(client.setState).toHaveBeenLastCalledWith({ fanSpeed: 'level3' });
      expect(accessory.fanAutoSwitch.getAttribute(OnOff, 'onOff')).toBe(false);
      expect(accessory.endpoint.getAttribute(FanControl, 'fanMode')).toBe(FanControl.FanMode.Medium);
    });

    test('should set the fan to auto, and back to the speed it last ran at', async () => {
      if (accessory.fanAutoSwitch === undefined) throw new Error('The auto fan switch is missing');
      client.state.fanSpeed = 'level5';
      await accessory.refresh();
      await writeAsController(accessory.fanAutoSwitch, 'OnOff', 'onOff', true);
      await accessory.flushCommands();
      expect(client.setState).toHaveBeenLastCalledWith({ fanSpeed: 'auto' });
      expect(accessory.fanAutoSwitch.getAttribute(OnOff, 'onOff')).toBe(true);
      expect(accessory.endpoint.getAttribute(FanControl, 'fanMode')).toBe(FanControl.FanMode.Auto);
      expect(accessory.endpoint.getAttribute(FanControl, 'percentSetting')).toBeNull();

      await writeAsController(accessory.fanAutoSwitch, 'OnOff', 'onOff', false);
      await accessory.flushCommands();
      expect(client.setState).toHaveBeenLastCalledWith({ fanSpeed: 'level5' });
    });

    test('should send nothing when auto is turned off while the fan is not on auto', async () => {
      if (accessory.fanAutoSwitch === undefined) throw new Error('The auto fan switch is missing');
      await writeAsController(accessory.fanAutoSwitch, 'OnOff', 'onOff', false);
      await accessory.flushCommands();
      expect(client.setState).not.toHaveBeenCalled();
      await accessory.dispose();
    });
  });

  describe('a unit with the auto fan speed as a step', () => {
    let client: FakeClient;
    let accessory: DaikinAccessory;

    test('should put auto below the speeds of the unit, in place of the fan mode Auto', async () => {
      client = createFakeClient({ fanSpeed: 'auto' });
      accessory = new DaikinAccessory({
        config: createDeviceConfig({ name: 'Attic', swingControl: 'hidden', fanAutoControl: 'firstStep' }),
        capabilities: createCapabilities(),
        client,
        log,
        vendorId,
      });
      await addAccessory(accessory);
      // Auto, then silent and level1 to level5.
      expect(accessory.endpoint.getAttribute(FanControl, 'speedMax')).toBe(7);
      expect(accessory.endpoint.getAttribute(FanControl, 'fanModeSequence')).toBe(FanControl.FanModeSequence.OffLowMedHigh);
      await accessory.refresh();
      expect(accessory.endpoint.getAttribute(FanControl, 'percentSetting')).toBe(14);
      expect(accessory.endpoint.getAttribute(FanControl, 'speedCurrent')).toBe(1);
      client.state.fanSpeed = 'silent';
      await accessory.refresh();
      expect(accessory.endpoint.getAttribute(FanControl, 'percentSetting')).toBe(28);
      expect(accessory.endpoint.getAttribute(FanControl, 'speedCurrent')).toBe(2);
    });

    test('should set auto from the first step, and a speed of the unit from the others', async () => {
      await writeAsController(accessory.endpoint, 'FanControl', 'percentSetting', 10);
      await accessory.flushCommands();
      expect(client.setState).toHaveBeenLastCalledWith({ fanSpeed: 'auto' });
      expect(accessory.endpoint.getAttribute(FanControl, 'percentSetting')).toBe(14);

      await writeAsController(accessory.endpoint, 'FanControl', 'percentSetting', 100);
      await accessory.flushCommands();
      expect(client.setState).toHaveBeenLastCalledWith({ fanSpeed: 'level5' });

      // Off is the first step, which is auto here.
      await writeAsController(accessory.endpoint, 'FanControl', 'percentSetting', 0);
      await accessory.flushCommands();
      expect(client.setState).toHaveBeenLastCalledWith({ fanSpeed: 'auto' });
      expect(accessory.endpoint.getAttribute(FanControl, 'percentSetting')).toBe(14);
      await accessory.dispose();
    });

    test('should put auto above the speeds of the unit, at 100 %', async () => {
      client = createFakeClient({ fanSpeed: 'auto' });
      const config = createDeviceConfig({ name: 'Conservatory', fanControl: 'percent', swingControl: 'hidden', fanAutoControl: 'lastStep' });
      accessory = new DaikinAccessory({ config, capabilities: createCapabilities(), client, log, vendorId });
      expect(accessory.endpoints).toHaveLength(1);
      await addAccessory(accessory);
      expect(accessory.endpoint.getAttribute(FanControl, 'fanModeSequence')).toBe(FanControl.FanModeSequence.OffLowMedHigh);
      await accessory.refresh();
      expect(accessory.endpoint.getAttribute(FanControl, 'percentSetting')).toBe(100);

      await writeAsController(accessory.endpoint, 'FanControl', 'percentSetting', 50);
      await accessory.flushCommands();
      // The fourth of silent, level1 to level5 and auto.
      expect(client.setState).toHaveBeenLastCalledWith({ fanSpeed: 'level3' });

      await writeAsController(accessory.endpoint, 'FanControl', 'percentSetting', 100);
      await accessory.flushCommands();
      expect(client.setState).toHaveBeenLastCalledWith({ fanSpeed: 'auto' });
      await accessory.dispose();
    });
  });

  describe('a unit with switches for its special modes', () => {
    const specialModes = { auto: [], dehumidify: [], cool: ['powerful', 'econo', 'streamer'], heat: ['powerful', 'streamer', 'heatPlus'], fan: ['streamer'] } as const;
    const capabilities = createCapabilities({ specialModes });
    const config = createDeviceConfig({ name: 'Suite', fanControl: 'hidden', swingControl: 'hidden', specialModeSwitches: ['powerful', 'econo', 'heatPlus'] });
    let client: FakeClient;
    let accessory: DaikinAccessory;

    test('should create a switch for each special mode that is asked for, on either adapter', async () => {
      client = createFakeClient({ specialModes: ['econo'] }, capabilities);
      accessory = new DaikinAccessory({ config, capabilities, client, log, vendorId });
      expect(accessory.endpoints).toHaveLength(4);
      expect([...accessory.specialModeSwitches.keys()]).toEqual(['powerful', 'econo', 'heatPlus']);
      expect(labelOf(accessory.specialModeSwitches.get('powerful'))).toBe('Suite Powerful');
      expect(labelOf(accessory.specialModeSwitches.get('econo'))).toBe('Suite Econo');
      expect(labelOf(accessory.specialModeSwitches.get('heatPlus'))).toBe('Suite Heat Plus');
      await addAccessory(accessory);
      await accessory.refresh();
      expect(accessory.specialModeSwitches.get('powerful')?.getAttribute(OnOff, 'onOff')).toBe(false);
      expect(accessory.specialModeSwitches.get('econo')?.getAttribute(OnOff, 'onOff')).toBe(true);

      const dsiot = new DaikinAccessory({ config: { ...config, name: 'Annex', protocol: 'dsiot' }, capabilities, client: createFakeClient({}, capabilities), log, vendorId });
      expect([...dsiot.specialModeSwitches.keys()]).toEqual(['powerful', 'econo', 'heatPlus']);
    });

    test('should turn a special mode on and off, each with a request of its own after the state', async () => {
      const powerful = accessory.specialModeSwitches.get('powerful');
      const econo = accessory.specialModeSwitches.get('econo');
      if (powerful === undefined || econo === undefined) throw new Error('The special mode switches are missing');
      await writeAsController(powerful, 'OnOff', 'onOff', true);
      await writeAsController(econo, 'OnOff', 'onOff', false);
      await writeAsController(accessory.endpoint, 'Thermostat', 'occupiedCoolingSetpoint', 2200);
      await accessory.flushCommands();
      expect(client.setState).toHaveBeenCalledWith({ targetTemperatureInC: 22 });
      expect(client.setSpecialMode.mock.calls).toEqual([
        ['powerful', true],
        ['econo', false],
      ]);
      expect(client.setState.mock.invocationCallOrder[0]).toBeLessThan(client.setSpecialMode.mock.invocationCallOrder[0] ?? 0);
      expect(powerful.getAttribute(OnOff, 'onOff')).toBe(true);
      expect(econo.getAttribute(OnOff, 'onOff')).toBe(false);
    });

    test('should not turn on a special mode the unit does not take in its mode', async () => {
      const econo = accessory.specialModeSwitches.get('econo');
      if (econo === undefined) throw new Error('The econo switch is missing');
      await writeAsController(accessory.endpoint, 'Thermostat', 'systemMode', Thermostat.SystemMode.Heat);
      await writeAsController(econo, 'OnOff', 'onOff', true);
      await accessory.flushCommands();
      expect(client.setSpecialMode).not.toHaveBeenCalled();
      expect(log.warn).toHaveBeenCalledWith('"Suite" does not take Econo in heat mode: the request is ignored');
      expect(econo.getAttribute(OnOff, 'onOff')).toBe(false);
    });

    test('should log a special mode the unit did not take', async () => {
      const powerful = accessory.specialModeSwitches.get('powerful');
      if (powerful === undefined) throw new Error('The powerful switch is missing');
      client.setSpecialMode.mockRejectedValueOnce(new DaikinError('Daikin command failed (ret=PARAM NG)', 502));
      await writeAsController(powerful, 'OnOff', 'onOff', false);
      await accessory.flushCommands();
      expect(log.error).toHaveBeenCalledWith('"Suite" did not turn Powerful off: Daikin command failed (ret=PARAM NG)');
      expect(powerful.getAttribute(OnOff, 'onOff')).toBe(true);
      await accessory.dispose();
    });

    test('should not turn on a special mode before the unit said which mode it is in', async () => {
      const early = new DaikinAccessory({ config: { ...config, name: 'Early', macAddress: macOf('Early') }, capabilities, client, log, vendorId });
      const powerful = early.specialModeSwitches.get('powerful');
      if (powerful === undefined) throw new Error('The powerful switch is missing');
      await addAccessory(early);
      await writeAsController(powerful, 'OnOff', 'onOff', true);
      await early.flushCommands();
      expect(log.warn).toHaveBeenCalledWith('"Early" does not take Powerful in its current mode: the request is ignored');
      expect(client.setSpecialMode).not.toHaveBeenCalled();
      await early.dispose();
    });
  });

  describe('a unit with its swing as native rocking', () => {
    test('should swing as the rocking of the fan control alone, on the axes the unit swings on', async () => {
      const client = createFakeClient();
      const config = createDeviceConfig({ name: 'Snug', swingControl: 'native' });
      const accessory = new DaikinAccessory({ config, capabilities: createCapabilities(), client, log, vendorId, commandDelayInMs: 500 });
      expect(accessory.verticalSwitch).toBeUndefined();
      expect(accessory.endpoints).toHaveLength(1);
      await addAccessory(accessory);
      await accessory.refresh();
      await writeAsController(accessory.endpoint, 'FanControl', 'rockSetting', { rockLeftRight: true, rockUpDown: true, rockRound: false });
      await accessory.flushCommands();
      expect(client.setState).toHaveBeenLastCalledWith({ swingMode: 'both' });
      expect(accessory.endpoint.getAttribute(FanControl, 'rockSetting')).toEqual({ rockLeftRight: true, rockUpDown: true, rockRound: false });
      await writeAsController(accessory.endpoint, 'FanControl', 'rockSetting', { rockLeftRight: false, rockUpDown: false, rockRound: false });
      await accessory.flushCommands();
      expect(client.setState).toHaveBeenLastCalledWith({ swingMode: 'off' });
      await accessory.dispose();

      // A unit that swings up and down alone rocks up and down alone.
      const upDown = createCapabilities({ swingModes: ['off', 'vertical'] });
      const vertical = new DaikinAccessory({
        config: createDeviceConfig({ name: 'Alcove', swingControl: 'native' }),
        capabilities: upDown,
        client: createFakeClient({}, upDown),
        log,
        vendorId,
      });
      await addAccessory(vertical);
      expect(vertical.endpoint.getAttribute(FanControl, 'rockSupport')).toEqual({ rockLeftRight: false, rockUpDown: true, rockRound: false });
      await writeAsController(vertical.endpoint, 'FanControl', 'rockSetting', { rockLeftRight: false, rockUpDown: true, rockRound: false });
      await vertical.flushCommands();
      expect(vertical.endpoint.getAttribute(FanControl, 'rockSetting')).toEqual({ rockLeftRight: false, rockUpDown: true, rockRound: false });
      await vertical.dispose();

      // And one that swings left and right alone rocks left and right alone.
      const leftRight = createCapabilities({ swingModes: ['off', 'horizontal'] });
      const horizontalClient = createFakeClient({ swingMode: 'off' }, leftRight);
      const horizontal = new DaikinAccessory({
        config: createDeviceConfig({ name: 'Bay', swingControl: 'native' }),
        capabilities: leftRight,
        client: horizontalClient,
        log,
        vendorId,
      });
      await addAccessory(horizontal);
      await writeAsController(horizontal.endpoint, 'FanControl', 'rockSetting', { rockLeftRight: true, rockUpDown: false, rockRound: false });
      await horizontal.flushCommands();
      expect(horizontalClient.setState).toHaveBeenLastCalledWith({ swingMode: 'horizontal' });
      await horizontal.dispose();
    });

    test('should rock on one axis alone when it is picked, and keep the other as it is', async () => {
      // The unit swings up and down already.
      const client = createFakeClient({ swingMode: 'vertical' });
      const config = createDeviceConfig({ name: 'Cupola', swingControl: 'native', swingAxes: 'horizontal' });
      const accessory = new DaikinAccessory({ config, capabilities: createCapabilities(), client, log, vendorId, commandDelayInMs: 500 });
      await addAccessory(accessory);
      await accessory.refresh();
      expect(accessory.endpoint.getAttribute(FanControl, 'rockSupport')).toEqual({ rockLeftRight: true, rockUpDown: false, rockRound: false });
      expect(accessory.endpoint.getAttribute(FanControl, 'rockSetting')).toEqual({ rockLeftRight: false, rockUpDown: false, rockRound: false });
      await writeAsController(accessory.endpoint, 'FanControl', 'rockSetting', { rockLeftRight: true, rockUpDown: false, rockRound: false });
      await accessory.flushCommands();
      expect(client.setState).toHaveBeenLastCalledWith({ swingMode: 'both' });
      expect(accessory.endpoint.getAttribute(FanControl, 'rockSetting')).toEqual({ rockLeftRight: true, rockUpDown: false, rockRound: false });
      await writeAsController(accessory.endpoint, 'FanControl', 'rockSetting', { rockLeftRight: false, rockUpDown: false, rockRound: false });
      await accessory.flushCommands();
      expect(client.setState).toHaveBeenLastCalledWith({ swingMode: 'vertical' });
      await accessory.dispose();

      // On a unit that does not swing on the axis picked, the rocking has the axes it swings on.
      const upDown = createCapabilities({ swingModes: ['off', 'vertical'] });
      const vertical = new DaikinAccessory({
        config: createDeviceConfig({ name: 'Turret', swingControl: 'native', swingAxes: 'horizontal' }),
        capabilities: upDown,
        client: createFakeClient({}, upDown),
        log,
        vendorId,
      });
      await addAccessory(vertical);
      expect(vertical.endpoint.getAttribute(FanControl, 'rockSupport')).toEqual({ rockLeftRight: false, rockUpDown: true, rockRound: false });
      await vertical.dispose();
    });

    test('should have one swing switch alone when one axis is picked, and keep the other as it is', async () => {
      // The unit swings up and down already.
      const client = createFakeClient({ swingMode: 'vertical' });
      const config = createDeviceConfig({ name: 'Lanai', swingControl: 'switches', swingAxes: 'horizontal' });
      const accessory = new DaikinAccessory({ config, capabilities: createCapabilities(), client, log, vendorId, commandDelayInMs: 500 });
      expect(accessory.verticalSwitch).toBeUndefined();
      await addAccessory(accessory);
      await accessory.refresh();
      const horizontalSwitch = accessory.horizontalSwitch;
      if (horizontalSwitch === undefined) throw new Error('The horizontal swing switch is missing');
      expect(horizontalSwitch.getAttribute(OnOff, 'onOff')).toBe(false);
      await writeAsController(horizontalSwitch, 'OnOff', 'onOff', true);
      await accessory.flushCommands();
      expect(client.setState).toHaveBeenLastCalledWith({ swingMode: 'both' });
      await writeAsController(horizontalSwitch, 'OnOff', 'onOff', false);
      await accessory.flushCommands();
      expect(client.setState).toHaveBeenLastCalledWith({ swingMode: 'vertical' });
      await accessory.dispose();

      // The switches that stand for the rocking of a unit without a fan control take the axis picked as well.
      const noFan = new DaikinAccessory({
        config: createDeviceConfig({ name: 'Belfry', swingControl: 'native', fanControl: 'hidden', swingAxes: 'vertical' }),
        capabilities: createCapabilities(),
        client: createFakeClient(),
        log,
        vendorId,
      });
      expect(noFan.verticalSwitch).toBeDefined();
      expect(noFan.horizontalSwitch).toBeUndefined();
      await noFan.dispose();
    });

    test('should give a unit without a fan control its swing switches, and a fan of its own the rocking', async () => {
      const noFan = new DaikinAccessory({
        config: createDeviceConfig({ name: 'Vault', swingControl: 'native', fanControl: 'hidden' }),
        capabilities: createCapabilities(),
        client: createFakeClient(),
        log,
        vendorId,
      });
      expect(noFan.endpoint.hasClusterServer(FanControl)).toBe(false);
      expect(noFan.verticalSwitch).toBeDefined();
      expect(noFan.horizontalSwitch).toBeDefined();
      await noFan.dispose();

      const client = createFakeClient();
      const config = createDeviceConfig({ name: 'Loggia', swingControl: 'native', hasSeparateFan: true });
      const accessory = new DaikinAccessory({ config, capabilities: createCapabilities(), client, log, vendorId, commandDelayInMs: 500 });
      await addAccessory(accessory);
      await accessory.refresh();
      const fan = accessory.fan;
      if (fan === undefined) throw new Error('The fan is missing');
      expect(fan.getAttribute(FanControl, 'rockSetting')).toEqual({ rockLeftRight: false, rockUpDown: true, rockRound: false });
      await writeAsController(fan, 'FanControl', 'rockSetting', { rockLeftRight: true, rockUpDown: false, rockRound: false });
      await accessory.flushCommands();
      expect(client.setState).toHaveBeenLastCalledWith({ swingMode: 'horizontal' });
      expect(fan.getAttribute(FanControl, 'rockSetting')).toEqual({ rockLeftRight: true, rockUpDown: false, rockRound: false });
      expect(accessory.endpoint.hasClusterServer(FanControl)).toBe(false);
      await accessory.dispose();
    });
  });

  describe('a unit that swings through the position of its vertical louver', () => {
    // An Airbase unit takes no swing mode: it swings at the vertical position swing, and reads as swinging up and down there.
    const capabilities = createCapabilities({ swingModes: [], verticalPositions: ['position1', 'position2', 'position3', 'position4', 'position5', 'swing'] });

    test('should swing up and down from its switch, and keep still again at the position the louver last held', async () => {
      const client = createFakeClient({ swingMode: 'off', verticalPosition: 'position3' }, capabilities);
      const accessory = new DaikinAccessory({ config: createDeviceConfig({ name: 'Louver Den' }), capabilities, client, log, vendorId, commandDelayInMs: 500 });
      expect(accessory.horizontalSwitch).toBeUndefined();
      const verticalSwitch = accessory.verticalSwitch;
      if (verticalSwitch === undefined) throw new Error('The vertical swing switch is missing');
      await addAccessory(accessory);
      await accessory.refresh();
      expect(verticalSwitch.getAttribute(OnOff, 'onOff')).toBe(false);

      await writeAsController(verticalSwitch, 'OnOff', 'onOff', true);
      await accessory.flushCommands();
      expect(client.setState).toHaveBeenLastCalledWith({ verticalPosition: 'swing' });
      client.state.swingMode = 'vertical';
      await accessory.refresh();
      expect(verticalSwitch.getAttribute(OnOff, 'onOff')).toBe(true);

      await writeAsController(verticalSwitch, 'OnOff', 'onOff', false);
      await accessory.flushCommands();
      expect(client.setState).toHaveBeenLastCalledWith({ verticalPosition: 'position3' });
      await accessory.dispose();
    });

    test('should keep still at the first fixed position when the louver was never seen at one, and send a fixed swing with every command', async () => {
      const client = createFakeClient({ swingMode: 'vertical', verticalPosition: 'swing' }, capabilities);
      const accessory = new DaikinAccessory({ config: createDeviceConfig({ name: 'Louver Loft', swingControl: 'select' }), capabilities, client, log, vendorId });
      await addAccessory(accessory);
      await accessory.refresh();
      const swingSelect = accessory.swingSelect;
      if (swingSelect === undefined) throw new Error('The swing select is missing');
      expect(swingSelect.getAttribute(ModeSelect, 'supportedModes')).toEqual([
        { label: 'Off', mode: 0, semanticTags: [] },
        { label: 'Vertical', mode: 1, semanticTags: [] },
      ]);
      expect(swingSelect.getAttribute(ModeSelect, 'currentMode')).toBe(1);
      await writeAsController(swingSelect, 'ModeSelect', 'currentMode', 0);
      await accessory.flushCommands();
      expect(client.setState).toHaveBeenLastCalledWith({ verticalPosition: 'position1' });
      await accessory.dispose();

      const hiddenClient = createFakeClient({}, capabilities);
      const config = createDeviceConfig({ name: 'Louver Nook', swingControl: 'hidden', swingModeWhenHidden: 'vertical' });
      const hidden = new DaikinAccessory({ config, capabilities, client: hiddenClient, log, vendorId });
      await addAccessory(hidden);
      await hidden.refresh();
      await writeAsController(hidden.endpoint, 'OnOff', 'onOff', false);
      await hidden.flushCommands();
      expect(hiddenClient.setState).toHaveBeenLastCalledWith({ power: false, verticalPosition: 'swing' });
      await hidden.dispose();
    });

    test('should leave out swing off on a unit that takes no fixed position', () => {
      const control: DaikinControl = { power: true, swingMode: 'off' };
      moveSwingToPosition(control, { swingModes: [], verticalPositions: ['swing'] });
      expect(control).toEqual({ power: true });
      // A unit that takes swing modes keeps them.
      const swinging: DaikinControl = { swingMode: 'vertical' };
      moveSwingToPosition(swinging, createCapabilities(), 'position2');
      expect(swinging).toEqual({ swingMode: 'vertical' });
    });
  });

  describe('a unit whose fan is a device of its own', () => {
    test('should put the fan control on a fan, and none on the air conditioner', async () => {
      const client = createFakeClient();
      const config = createDeviceConfig({ name: 'Porch', swingControl: 'hidden', hasSeparateFan: true });
      const accessory = new DaikinAccessory({ config, capabilities: createCapabilities(), client, log, vendorId });
      expect(accessory.endpoints).toHaveLength(2);
      expect(labelOf(accessory.fan)).toBe('Porch Fan');
      expect(accessory.endpoint.hasClusterServer(FanControl)).toBe(false);
      await addAccessory(accessory);
      await accessory.refresh();
      // level3 is the fourth of silent, level1 to level5.
      expect(accessory.fan?.getAttribute(FanControl, 'percentSetting')).toBe(66);
      expect(accessory.fan?.getAttribute(FanControl, 'speedCurrent')).toBe(4);
      expect(accessory.fan?.getAttribute(BridgedDeviceBasicInformation, 'reachable')).toBe(true);

      if (accessory.fan === undefined) throw new Error('The fan is missing');
      await writeAsController(accessory.fan, 'FanControl', 'percentSetting', 100);
      await accessory.flushCommands();
      expect(client.setState).toHaveBeenCalledWith({ fanSpeed: 'level5' });
      expect(accessory.fan.getAttribute(FanControl, 'percentSetting')).toBe(100);

      // It is on and off with the air conditioner, and shows the speed the unit holds, also while the unit is off.
      expect(accessory.fan.getAttribute(OnOff, 'onOff')).toBe(true);
      client.state.power = false;
      await accessory.refresh();
      expect(accessory.endpoint.getAttribute(OnOff, 'onOff')).toBe(false);
      expect(accessory.fan.getAttribute(OnOff, 'onOff')).toBe(false);
      expect(accessory.fan.getAttribute(FanControl, 'percentSetting')).toBe(100);
      await accessory.dispose();
    });

    test('should turn the unit on and off from the fan', async () => {
      const client = createFakeClient();
      const config = createDeviceConfig({ name: 'Gazebo', swingControl: 'hidden', hasSeparateFan: true });
      const accessory = new DaikinAccessory({ config, capabilities: createCapabilities(), client, log, vendorId });
      await addAccessory(accessory);
      await accessory.refresh();
      if (accessory.fan === undefined) throw new Error('The fan is missing');
      await writeAsController(accessory.fan, 'OnOff', 'onOff', false);
      await accessory.flushCommands();
      expect(client.setState).toHaveBeenLastCalledWith({ power: false });
      expect(accessory.endpoint.getAttribute(OnOff, 'onOff')).toBe(false);

      await writeAsController(accessory.fan, 'OnOff', 'onOff', true);
      await accessory.flushCommands();
      expect(client.setState).toHaveBeenLastCalledWith({ power: true });
      expect(accessory.endpoint.getAttribute(OnOff, 'onOff')).toBe(true);
      expect(accessory.fan.getAttribute(OnOff, 'onOff')).toBe(true);

      accessory.fan.eventsOf('onOff').onOff$Changed?.emit(false, true, offline);
      await accessory.flushCommands();
      expect(client.setState).toHaveBeenCalledTimes(2);

      // An app drags the fan to 0 to turn it off: the unit keeps its speed.
      await writeTogetherAsController(accessory.fan, [
        ['FanControl', 'percentSetting', 0],
        ['OnOff', 'onOff', false],
      ]);
      await accessory.flushCommands();
      expect(client.setState).toHaveBeenLastCalledWith({ power: false });
      expect(client.state.fanSpeed).toBe('level3');
      await accessory.dispose();
    });

    test('should have no fan when the fan speed is not shown', () => {
      const config = createDeviceConfig({ name: 'Hall', fanControl: 'hidden', swingControl: 'hidden', hasSeparateFan: true });
      const accessory = new DaikinAccessory({ config, capabilities: createCapabilities(), client: createFakeClient(), log, vendorId });
      expect(accessory.endpoints).toHaveLength(1);
      expect(accessory.fan).toBeUndefined();
    });
  });

  describe('a unit that gives its humidity and its outdoor temperature', () => {
    const config = createDeviceConfig({ name: 'Roof', fanControl: 'hidden', swingControl: 'hidden' });

    test('should show the humidity on the air conditioner and the outdoor temperature on a sensor of its own', async () => {
      const client = createFakeClient();
      client.sensors = { indoorTemperatureInC: 26.5, outdoorTemperatureInC: 31, indoorHumidityInPercent: 60 };
      const reportedSensors = { hasHumidity: true, hasOutdoorTemperature: true };
      const accessory = new DaikinAccessory({ config, capabilities: createCapabilities(), reportedSensors, client, log, vendorId });
      expect(accessory.endpoints).toHaveLength(2);
      expect(labelOf(accessory.outdoorTemperatureSensor)).toBe('Roof Outdoor Temperature');
      await addAccessory(accessory);
      // Neither has a value before the unit is read.
      expect(accessory.endpoint.getAttribute(RelativeHumidityMeasurement, 'measuredValue')).toBeNull();
      expect(accessory.outdoorTemperatureSensor?.getAttribute(TemperatureMeasurement, 'measuredValue')).toBeNull();
      await accessory.refresh();
      expect(accessory.endpoint.getAttribute(RelativeHumidityMeasurement, 'measuredValue')).toBe(6000);
      expect(accessory.outdoorTemperatureSensor?.getAttribute(TemperatureMeasurement, 'measuredValue')).toBe(3100);
      expect(accessory.outdoorTemperatureSensor?.getAttribute(BridgedDeviceBasicInformation, 'reachable')).toBe(true);
      expect(accessory.getNewlyReportedSensors()).toBeUndefined();

      // A reading that stops coming keeps its place, without a value.
      client.sensors = { indoorTemperatureInC: 26.5, outdoorTemperatureInC: null, indoorHumidityInPercent: null };
      await accessory.refresh();
      expect(accessory.endpoint.getAttribute(RelativeHumidityMeasurement, 'measuredValue')).toBeNull();
      expect(accessory.outdoorTemperatureSensor?.getAttribute(TemperatureMeasurement, 'measuredValue')).toBeNull();
      expect(accessory.getNewlyReportedSensors()).toBeUndefined();
      await accessory.dispose();
    });

    test('should tell when the unit gives a reading its endpoints were not built for', async () => {
      const client = createFakeClient();
      const accessory = new DaikinAccessory({ config: { ...config, name: 'Cellar', macAddress: macOf('Cellar') }, capabilities: createCapabilities(), client, log, vendorId });
      expect(accessory.endpoints).toHaveLength(1);
      expect(accessory.endpoint.hasClusterServer(RelativeHumidityMeasurement)).toBe(false);
      await addAccessory(accessory);
      // Nothing is known before the unit is read, and the thermostat shows no room temperature of its own making.
      expect(accessory.getNewlyReportedSensors()).toBeUndefined();
      await accessory.clearReadings();
      expect(accessory.endpoint.getAttribute(Thermostat, 'localTemperature')).toBeNull();
      await accessory.refresh();
      expect(accessory.getNewlyReportedSensors()).toBeUndefined();
      client.sensors.indoorHumidityInPercent = 55;
      await accessory.refresh();
      expect(accessory.getNewlyReportedSensors()).toEqual({ hasHumidity: true, hasOutdoorTemperature: false });
      await accessory.dispose();
    });

    test('should show the humidity on a sensor of its own too when asked to', async () => {
      const client = createFakeClient();
      client.sensors = { indoorTemperatureInC: 26.5, outdoorTemperatureInC: null, indoorHumidityInPercent: 60 };
      const separate = { ...config, name: 'Pantry', macAddress: macOf('Pantry'), hasSeparateHumiditySensor: true };
      const reportedSensors = { hasHumidity: true, hasOutdoorTemperature: false };
      const accessory = new DaikinAccessory({ config: separate, capabilities: createCapabilities(), reportedSensors, client, log, vendorId });
      expect(accessory.endpoints).toHaveLength(2);
      expect(labelOf(accessory.humiditySensor)).toBe('Pantry Humidity');
      expect(accessory.humiditySensor?.serialNumber).toBe(`${macOf('Pantry')}-R`);
      // The air conditioner keeps the humidity, as it keeps the room temperature.
      expect(accessory.endpoint.hasClusterServer(RelativeHumidityMeasurement)).toBe(true);
      await addAccessory(accessory);
      expect(accessory.humiditySensor?.getAttribute(RelativeHumidityMeasurement, 'measuredValue')).toBeNull();
      await accessory.refresh();
      expect(accessory.humiditySensor?.getAttribute(RelativeHumidityMeasurement, 'measuredValue')).toBe(6000);
      expect(accessory.endpoint.getAttribute(RelativeHumidityMeasurement, 'measuredValue')).toBe(6000);
      expect(accessory.humiditySensor?.getAttribute(BridgedDeviceBasicInformation, 'reachable')).toBe(true);
      await accessory.dispose();
    });

    test('should have no outdoor sensor when none is asked for, and not take the outdoor temperature for a new reading', async () => {
      const client = createFakeClient();
      client.sensors = { indoorTemperatureInC: 26.5, outdoorTemperatureInC: 31, indoorHumidityInPercent: null };
      // A sensor of its own for a humidity the unit never gave is no sensor either.
      const withoutOutdoor = { ...config, name: 'Veranda', macAddress: macOf('Veranda'), hasOutdoorTemperatureSensor: false, hasSeparateHumiditySensor: true };
      const accessory = new DaikinAccessory({ config: withoutOutdoor, capabilities: createCapabilities(), client, log, vendorId });
      expect(accessory.endpoints).toHaveLength(1);
      await addAccessory(accessory);
      await accessory.refresh();
      expect(accessory.getNewlyReportedSensors()).toBeUndefined();
      await accessory.dispose();

      // Nor once the unit is known to give it.
      const reportedSensors = { hasHumidity: false, hasOutdoorTemperature: true };
      const known = new DaikinAccessory({ config: withoutOutdoor, capabilities: createCapabilities(), reportedSensors, client: createFakeClient(), log, vendorId });
      expect(known.outdoorTemperatureSensor).toBeUndefined();
      expect(known.humiditySensor).toBeUndefined();
    });
  });

  describe('a unit with a mode select and a swing select', () => {
    test('should show the mode and the swing of the unit, and send what a controller picks', async () => {
      const config = createDeviceConfig({ name: 'Workshop', modeControl: 'select', swingControl: 'select' });
      const capabilities = createCapabilities({ modes: ['cool', 'heat', 'dehumidify'], swingModes: ['off', 'vertical'] });
      const client = createFakeClient({ power: false, mode: 'heat', swingMode: 'vertical' });
      const accessory = new DaikinAccessory({ config, capabilities, reportedSensors: { hasHumidity: false, hasOutdoorTemperature: false }, client, log, vendorId });
      // The select takes the place of the swing switches, and of the rocking of the fan control.
      expect(accessory.endpoints).toEqual([accessory.endpoint, accessory.modeSelect, accessory.swingSelect]);
      expect(accessory.verticalSwitch).toBeUndefined();
      expect(accessory.endpoint.hasAttributeServer(FanControl, 'rockSetting')).toBe(false);
      expect(labelOf(accessory.modeSelect)).toBe('Workshop Mode');
      expect(labelOf(accessory.swingSelect)).toBe('Workshop Swing');
      await addAccessory(accessory);
      // Off and the modes the unit takes, each with the same number whatever the unit takes.
      expect(accessory.modeSelect?.getAttribute(ModeSelect, 'description')).toBe('Mode');
      expect(accessory.modeSelect?.getAttribute(ModeSelect, 'supportedModes')).toEqual([
        { label: 'Off', mode: 0, semanticTags: [] },
        { label: 'Cool', mode: 2, semanticTags: [] },
        { label: 'Heat', mode: 3, semanticTags: [] },
        { label: 'Dry', mode: 4, semanticTags: [] },
      ]);
      expect(accessory.swingSelect?.getAttribute(ModeSelect, 'supportedModes')).toEqual([
        { label: 'Off', mode: 0, semanticTags: [] },
        { label: 'Vertical', mode: 1, semanticTags: [] },
      ]);

      // A unit that is off shows Off, as the system mode of the thermostat does.
      await accessory.refresh();
      expect(accessory.modeSelect?.getAttribute(ModeSelect, 'currentMode')).toBe(0);
      expect(accessory.swingSelect?.getAttribute(ModeSelect, 'currentMode')).toBe(1);

      if (accessory.modeSelect === undefined || accessory.swingSelect === undefined) throw new Error('A select is missing');
      // Picking a mode turns the unit on in it.
      await writeAsController(accessory.modeSelect, 'ModeSelect', 'currentMode', 4);
      await accessory.flushCommands();
      expect(client.setState).toHaveBeenLastCalledWith({ power: true, mode: 'dehumidify' });
      expect(accessory.endpoint.getAttribute(Thermostat, 'systemMode')).toBe(Thermostat.SystemMode.Dry);
      expect(accessory.modeSelect.getAttribute(ModeSelect, 'currentMode')).toBe(4);
      // Picking Off turns the unit off.
      await writeAsController(accessory.modeSelect, 'ModeSelect', 'currentMode', 0);
      await accessory.flushCommands();
      expect(client.setState).toHaveBeenLastCalledWith({ power: false });
      expect(accessory.endpoint.getAttribute(Thermostat, 'systemMode')).toBe(Thermostat.SystemMode.Off);
      await writeAsController(accessory.swingSelect, 'ModeSelect', 'currentMode', 0);
      await accessory.flushCommands();
      expect(client.setState).toHaveBeenLastCalledWith({ swingMode: 'off' });
      expect(accessory.swingSelect.getAttribute(ModeSelect, 'currentMode')).toBe(0);

      // A swing mode the select does not list leaves it as it was.
      client.state.swingMode = 'both';
      await accessory.refresh();
      expect(accessory.swingSelect.getAttribute(ModeSelect, 'currentMode')).toBe(0);
      await accessory.dispose();
    });

    test('should tell the selects of a composed device apart by their tags, beside a switch', async () => {
      const config = createDeviceConfig({ name: 'Atrium', modeControl: 'select', swingControl: 'select', fanAutoControl: 'switch', isComposed: true });
      const accessory = new DaikinAccessory({ config, capabilities: createCapabilities(), client: createFakeClient(), log, vendorId });
      expect(accessory.endpoints).toEqual([accessory.endpoint]);
      expect(accessory.endpoint.getChildEndpoints()).toEqual([accessory.fanAutoSwitch, accessory.modeSelect, accessory.swingSelect]);
      // The switches and the selects are numbered each on their own.
      expect(accessory.fanAutoSwitch?.tagList).toEqual([{ ...CommonNumberTag.One, label: 'Auto Fan' }]);
      expect(accessory.modeSelect?.tagList).toEqual([{ ...CommonNumberTag.One, label: 'Mode' }]);
      expect(accessory.swingSelect?.tagList).toEqual([{ ...CommonNumberTag.Two, label: 'Swing' }]);
      expect(accessory.modeSelect?.deviceName).toBeUndefined();
      await addAccessory(accessory);
      expect(accessory.endpoint.getAttribute(Descriptor, 'partsList')).toHaveLength(3);
      await accessory.refresh();
      expect(accessory.modeSelect?.getAttribute(ModeSelect, 'currentMode')).toBe(2);
      expect(accessory.swingSelect?.getAttribute(ModeSelect, 'currentMode')).toBe(1);
      expect(accessory.fanAutoSwitch?.getAttribute(OnOff, 'onOff')).toBe(false);
      await accessory.dispose();
    });
  });

  describe('a unit whose fan, switches and humidity sensor are parts of the air conditioner', () => {
    const config = createDeviceConfig({
      name: 'Mezzanine',
      hasSeparateFan: true,
      modeControl: 'switches',
      modeSwitches: ['dehumidify'],
      hasSeparateHumiditySensor: true,
      isComposed: true,
    });
    const reportedSensors = { hasHumidity: true, hasOutdoorTemperature: true };

    test('should register the air conditioner and the outdoor sensor, and tell its parts apart by their tags', async () => {
      const client = createFakeClient();
      client.sensors = { indoorTemperatureInC: 26.5, outdoorTemperatureInC: 31, indoorHumidityInPercent: 60 };
      const accessory = new DaikinAccessory({ config, capabilities: createCapabilities(), reportedSensors, client, log, vendorId });
      const dry = getModeSwitch(accessory, 'dehumidify');
      const parts = [accessory.fan, accessory.verticalSwitch, accessory.horizontalSwitch, dry, accessory.humiditySensor];
      // The outdoor sensor is a device of its own, which can be put in a room other than that of the air conditioner.
      expect(accessory.endpoints).toEqual([accessory.endpoint, accessory.outdoorTemperatureSensor]);
      expect(accessory.endpoint.getChildEndpoints()).toEqual(parts);
      // A part has no name of its own. Each switch has a number, and says what it is in the label of that number.
      for (const part of parts) expect(part?.deviceName).toBeUndefined();
      expect(accessory.fan?.tagList).toBeUndefined();
      expect(accessory.humiditySensor?.tagList).toBeUndefined();
      expect(accessory.verticalSwitch?.tagList).toEqual([{ ...CommonNumberTag.One, label: 'Vertical Swing' }]);
      expect(accessory.horizontalSwitch?.tagList).toEqual([{ ...CommonNumberTag.Two, label: 'Horizontal Swing' }]);
      expect(dry.tagList).toEqual([{ ...CommonNumberTag.Three, label: 'Dry Mode' }]);
      expect(labelOf(accessory.outdoorTemperatureSensor)).toBe('Mezzanine Outdoor Temperature');

      await addAccessory(accessory);
      expect(accessory.endpoint.getAttribute(Descriptor, 'partsList')).toHaveLength(5);
      expect(dry.getAttribute(Descriptor, 'tagList')).toEqual([{ ...CommonNumberTag.Three, label: 'Dry Mode' }]);
      await accessory.refresh();
      expect(accessory.fan?.getAttribute(FanControl, 'percentSetting')).toBe(66);
      expect(accessory.verticalSwitch?.getAttribute(OnOff, 'onOff')).toBe(true);
      expect(accessory.horizontalSwitch?.getAttribute(OnOff, 'onOff')).toBe(false);
      expect(accessory.outdoorTemperatureSensor?.getAttribute(TemperatureMeasurement, 'measuredValue')).toBe(3100);
      expect(accessory.humiditySensor?.getAttribute(RelativeHumidityMeasurement, 'measuredValue')).toBe(6000);
      expect(accessory.endpoint.getAttribute(RelativeHumidityMeasurement, 'measuredValue')).toBe(6000);
      // The air conditioner says whether the unit is reachable for its parts, and the outdoor sensor for itself.
      expect(accessory.endpoint.getAttribute(BridgedDeviceBasicInformation, 'reachable')).toBe(true);
      expect(accessory.outdoorTemperatureSensor?.getAttribute(BridgedDeviceBasicInformation, 'reachable')).toBe(true);
      for (const part of parts) expect(part?.hasClusterServer(BridgedDeviceBasicInformation)).toBe(false);

      if (accessory.fan === undefined) throw new Error('A part is missing');
      await writeAsController(dry, 'OnOff', 'onOff', true);
      await accessory.flushCommands();
      expect(client.setState).toHaveBeenLastCalledWith({ power: true, mode: 'dehumidify' });
      expect(accessory.endpoint.getAttribute(Thermostat, 'systemMode')).toBe(Thermostat.SystemMode.Dry);
      await writeAsController(accessory.fan, 'FanControl', 'percentSetting', 100);
      await accessory.flushCommands();
      expect(client.setState).toHaveBeenLastCalledWith({ fanSpeed: 'level5' });
      await accessory.dispose();
    });

    test('should give a second device parts of its own', async () => {
      const other = { ...config, name: 'Gallery', macAddress: macOf('Gallery') };
      const accessory = new DaikinAccessory({ config: other, capabilities: createCapabilities(), reportedSensors, client: createFakeClient(), log, vendorId });
      await addAccessory(accessory);
      await accessory.refresh();
      expect(accessory.endpoint.getAttribute(Descriptor, 'partsList')).toHaveLength(5);
      expect(accessory.verticalSwitch?.getAttribute(OnOff, 'onOff')).toBe(true);
      await accessory.dispose();
    });
  });

  describe('fan sequences', () => {
    test('should offer Low and High to a unit with two speeds and auto, and High alone to a unit with one', async () => {
      const twoSpeeds = createCapabilities({ fanSpeeds: ['auto', 'level1', 'level5'], swingModes: ['off', 'horizontal'] });
      const two = new DaikinAccessory({ config: createDeviceConfig({ name: 'Two', fanControl: 'percent' }), capabilities: twoSpeeds, client: createFakeClient(), log, vendorId });
      expect(two.endpoints).toHaveLength(2);
      expect(two.verticalSwitch).toBeUndefined();
      await addAccessory(two);
      expect(two.endpoint.getAttribute(FanControl, 'fanModeSequence')).toBe(FanControl.FanModeSequence.OffLowHighAuto);
      // A switch works before the unit was ever read: the swing is taken to be off until then.
      if (two.horizontalSwitch === undefined) throw new Error('The horizontal swing switch is missing');
      const twoClient = createFakeClient();
      await two.updateConnection(createDeviceConfig({ name: 'Two', fanControl: 'percent' }), twoClient);
      await writeAsController(two.horizontalSwitch, 'OnOff', 'onOff', true);
      await two.flushCommands();
      expect(twoClient.setState).toHaveBeenCalledWith({ swingMode: 'horizontal' });

      const oneSpeed = createCapabilities({ fanSpeeds: ['level3'], swingModes: [] });
      const one = new DaikinAccessory({ config: createDeviceConfig({ name: 'One' }), capabilities: oneSpeed, client: createFakeClient(), log, vendorId });
      await addAccessory(one);
      expect(one.endpoint.getAttribute(FanControl, 'fanModeSequence')).toBe(FanControl.FanModeSequence.OffHigh);
      expect(one.endpoint.getAttribute(FanControl, 'speedMax')).toBe(1);
      await two.dispose();
      await one.dispose();
    });

    test('should expose no fan to a unit whose fan is not controllable', () => {
      const capabilities = createCapabilities({ fanSpeeds: [] });
      const accessory = new DaikinAccessory({ config: createDeviceConfig({ name: 'None' }), capabilities, client: createFakeClient(), log, vendorId });
      expect(accessory.endpoint.hasClusterServer(FanControl)).toBe(false);
    });
  });

  test('should read no fan speed from a fan control that holds no percent outside of Auto', () => {
    // Matter holds no percent in Auto alone, so this guards against a fan control that breaks the rule.
    const endpoint = { getAttribute: (_cluster: unknown, attribute: string) => (attribute === 'fanMode' ? FanControl.FanMode.Low : null) } as unknown as MatterbridgeEndpoint;
    expect(readFanSpeed(endpoint, ['level1', 'level2'])).toBeUndefined();
    // A fan speed that cannot be read is left out of the command.
    const pending = new PendingCommand();
    pending.requestFanSpeed();
    const unit = { state: undefined, capabilities: createCapabilities(), fanSteps: ['level1', 'level2'] as const, lastManualFanSpeed: undefined, modeReplacements: {} };
    expect(pending.resolve(unit, vi.fn()).control).toEqual({});
  });

  test('should wait 1, 2, 4, 8 and 8 seconds before the retries by default', () => {
    expect(defaultCommandRetryDelaysInMs).toEqual([1000, 2000, 4000, 8000, 8000]);
  });

  test('should let the newer value of each setting win when commands are added', () => {
    const unit = { state: undefined, capabilities: createCapabilities(), fanSteps: [], lastManualFanSpeed: undefined, modeReplacements: {} } as const;
    const older = new PendingCommand();
    older.requestControl({ power: true, mode: 'cool' });
    older.requestSetpoint('cool', 20);
    older.requestSwing('vertical', true);
    older.requestFanAuto(true);
    older.requestSpecialMode('powerful', true);
    older.requestSpecialMode('streamer', false);
    const newer = new PendingCommand();
    newer.requestSetpoint('cool', 23);
    newer.requestSwing('horizontal', true);
    newer.requestFanSpeed();
    older.add(newer);
    expect(older.resolve(unit, () => 'level2')).toEqual({
      control: { power: true, mode: 'cool', targetTemperatureInC: 23, swingMode: 'both', fanSpeed: 'level2' },
      specialModes: { powerful: true, streamer: false },
    });
    // Off wins over on, and takes the special modes that were to be turned on with it. A setpoint does not turn the unit on.
    const newest = new PendingCommand();
    newest.requestControl({ power: false });
    newest.requestFanAuto(true);
    older.add(newest);
    expect(older.resolve(unit, () => 'level2')).toEqual({
      control: { power: false, mode: 'cool', targetTemperatureInC: 23, swingMode: 'both', fanSpeed: 'auto' },
      specialModes: { streamer: false },
    });
  });

  test('should send no setpoint for a mode shown as one that has none', () => {
    const pending = new PendingCommand();
    pending.requestControl({ mode: 'cool' });
    pending.requestSetpoint('cool', 22);
    const unit = { state: undefined, capabilities: createCapabilities(), fanSteps: [], lastManualFanSpeed: undefined, modeReplacements: { cool: 'fan' } } as const;
    expect(pending.resolve(unit, vi.fn()).control).toEqual({ mode: 'cool' });
  });

  test('should read the unit at once when its endpoints are in no Matter node yet', async () => {
    const client = createFakeClient();
    const accessory = new DaikinAccessory({ config: createDeviceConfig({ name: 'Annex' }), capabilities: createCapabilities(), client, log, vendorId });
    // There is no node to wait for.
    expect(await accessory.refresh()).toBe(true);
    expect(client.getStateAndSensors).toHaveBeenCalledOnce();
    await accessory.dispose();
  });

  test('should refuse a unit that neither cools nor heats', () => {
    const capabilities = createCapabilities({ modes: ['fan'] });
    expect(() => new DaikinAccessory({ config: createDeviceConfig(), capabilities, client: createFakeClient(), log, vendorId })).toThrow('neither cools nor heats');
  });
});
