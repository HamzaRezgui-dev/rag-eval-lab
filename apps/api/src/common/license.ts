import { ApiProperty } from '@nestjs/swagger';

export class LicenseDto {
  @ApiProperty({ example: 'CC-BY-SA-4.0' })
  spdx: string;

  @ApiProperty()
  attribution: string;
}

/** License of every question and paragraph text the api returns from its own database
 * (runs, results). Same text as ml-serve's HOTPOTQA_LICENSE, which /api/search relays;
 * a contract test keeps the two equal. */
export const HOTPOTQA_LICENSE: LicenseDto = {
  spdx: 'CC-BY-SA-4.0',
  attribution:
    'Questions and paragraphs from HotpotQA (Yang et al., 2018), licensed CC BY-SA 4.0; ' +
    'paragraph text from Wikipedia, CC BY-SA. Modified: paragraphs deduplicated and ' +
    'merged into a single pool.',
};
