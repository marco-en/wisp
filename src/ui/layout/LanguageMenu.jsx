// Pick the language of the interface. In the top bar, so it is reachable
// before there is a profile: someone landing on the welcome form in a language
// they don't read has to be able to change it there.
//
// Each language is listed under its own name, which is the one thing a reader
// who can't read the current language will recognize.

import { useState } from 'react';
import IconButton from '@mui/material/IconButton';
import ListItemText from '@mui/material/ListItemText';
import Menu from '@mui/material/Menu';
import MenuItem from '@mui/material/MenuItem';
import Tooltip from '@mui/material/Tooltip';
import TranslateIcon from '@mui/icons-material/Translate';
import CheckIcon from '@mui/icons-material/Check';
import { LANGUAGES } from '../i18n/languages.js';
import { useI18n } from '../i18n/index.jsx';

export function LanguageMenu() {
  const { t, language, setLanguage } = useI18n();
  const [anchor, setAnchor] = useState(null);

  const choose = (code) => {
    setAnchor(null);
    if (code !== language) setLanguage(code);
  };

  return (
    <>
      <Tooltip title={t('language.label')}>
        <IconButton
          className="language-open"
          aria-label={t('language.choose')}
          aria-haspopup="menu"
          onClick={(event) => setAnchor(event.currentTarget)}
          size="small"
        >
          <TranslateIcon />
        </IconButton>
      </Tooltip>
      <Menu anchorEl={anchor} open={Boolean(anchor)} onClose={() => setAnchor(null)} className="language-menu">
        {LANGUAGES.map((item) => (
          <MenuItem
            key={item.code}
            className="language-item"
            data-lang={item.code}
            selected={item.code === language}
            onClick={() => choose(item.code)}
          >
            {/* The name is in its own language, so it keeps its own direction inside a mirrored menu. */}
            <ListItemText lang={item.code} slotProps={{ primary: { dir: item.dir } }}>
              {item.name}
            </ListItemText>
            {item.code === language && <CheckIcon fontSize="small" sx={{ ml: 2, opacity: 0.7 }} />}
          </MenuItem>
        ))}
      </Menu>
    </>
  );
}
