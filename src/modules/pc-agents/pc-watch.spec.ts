import {
  cleanHardware,
  cleanPeripherals,
  hardwareChanges,
  healthWarnings,
  unplugged,
} from './pc-watch';

const hw = cleanHardware({
  cpu: 'AMD Ryzen 5 5600X',
  ramGb: 15.9,
  gpus: ['NVIDIA GeForce RTX 3060', 'Microsoft Remote Display Adapter'],
  disks: ['Samsung SSD 980 (500 GB)', 'WDC WD10 (1000 GB)'],
})!;

describe('pc-watch', () => {
  it('cleans hardware and drops virtual display adapters', () => {
    expect(hw.gpus).toEqual(['NVIDIA GeForce RTX 3060']);
    expect(cleanHardware('nope')).toBeNull();
  });

  it('sees no change for the same PC, small RAM drift included', () => {
    expect(hardwareChanges(hw, { ...hw, ramGb: 15.4 })).toEqual([]);
  });

  it('reports a pulled RAM stick, a swapped GPU and a removed disk', () => {
    const after = {
      ...hw,
      ramGb: 7.9,
      gpus: ['NVIDIA GeForce GT 710'],
      disks: ['Samsung SSD 980 (500 GB)'],
    };
    expect(hardwareChanges(hw, after)).toEqual([
      'RAM 16 GB → 8 GB',
      'Graphics card removed: NVIDIA GeForce RTX 3060',
      'Graphics card added: NVIDIA GeForce GT 710',
      'Disk removed: WDC WD10 (1000 GB)',
    ]);
  });

  it('counts identical disks one by one', () => {
    const two = { ...hw, disks: ['X (500 GB)', 'X (500 GB)'] };
    expect(hardwareChanges(two, { ...two, disks: ['X (500 GB)'] })).toEqual([
      'Disk removed: X (500 GB)',
    ]);
  });

  it('reports unplugged devices, not newly plugged ones', () => {
    const before = cleanPeripherals({
      keyboard: 2,
      mouse: 1,
      headsets: ['HyperX Cloud'],
    })!;
    expect(unplugged(before, { keyboard: 0, mouse: 1, headsets: [] })).toEqual([
      'Keyboard unplugged',
      'Headset unplugged: HyperX Cloud',
    ]);
    expect(
      unplugged(before, {
        keyboard: 3,
        mouse: 2,
        headsets: ['HyperX Cloud', 'Other'],
      }),
    ).toEqual([]);
    expect(cleanPeripherals({ keyboard: -1, mouse: 1 })).toBeNull();
  });

  it('warns about heat and a full disk', () => {
    expect(
      healthWarnings({ gpuTemp: 88, cpuTemp: 70, disk: 40, diskFreeGb: 200 }),
    ).toEqual(['GPU hot (88°C)']);
    expect(
      healthWarnings({ gpuTemp: null, cpuTemp: 95, disk: 5, diskFreeGb: 12 }),
    ).toEqual(['CPU hot (95°C)', 'Disk almost full (12 GB free)']);
    expect(healthWarnings(null)).toEqual([]);
  });
});
