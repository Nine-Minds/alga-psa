export type TagSize = 'sm' | 'md' | 'lg';

export interface TagInputSizeConfig {
  iconSize: number;
  /** The width of the field; its height is the control size of the same name. */
  inputClass: string;
  buttonSize: 'sm' | 'default' | 'lg';
}

export const tagInputSizeConfig: Record<TagSize, TagInputSizeConfig> = {
  sm: { iconSize: 12, inputClass: 'w-24', buttonSize: 'sm' },
  md: { iconSize: 16, inputClass: 'w-32', buttonSize: 'default' },
  lg: { iconSize: 18, inputClass: 'w-36', buttonSize: 'lg' },
};
